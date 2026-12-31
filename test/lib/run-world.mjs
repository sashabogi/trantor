// Two machines in one folder for `trantor run`: a stand-in ssh starts what it is told in the other one's home.
// rsync, git, the runner and the CLI are the real ones.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { eventually } from "./waits.mjs";

const CLI = fileURLToPath(new URL("../../bin/cli.mjs", import.meta.url));
const GB = 1024 ** 3;

const SSH = `#!${process.execPath}
const { spawn } = require("node:child_process"), fs = require("node:fs");
const world = ${"WORLD"}, args = process.argv.slice(2);
while (args[0]?.startsWith("-")) args.splice(0, args[0] === "-o" ? 2 : 1);
const [host, ...command] = args;
fs.appendFileSync(world + "/ssh.log", process.pid + " " + process.argv.slice(2).join(" ") + "\\n");
if (host === "attic" || fs.existsSync(world + "/down")) { console.error("ssh: connect to host " + host + " port 22: Connection refused"); process.exit(255); }
const env = { ...process.env, HOME: world + "/there", SHELL: world + "/bin/login" };
for (const name of ["AGENT_BUS_DIR", "RELAY_DATA_DIR", "TRANTOR_RUN_MARKS", "SECRET_FOR_JOB"]) delete env[name];
const child = spawn("/bin/sh", ["-c", command.join(" ")], { cwd: env.HOME, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
process.stdin.pipe(child.stdin); child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr);
child.stdin.on("error", () => {});
child.on("close", code => { process.exitCode = code ?? 255; process.stdin.destroy(); });
`;

export function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
export const gone = pid => eventually(() => !alive(pid), `process ${pid} to end`);

export function runWorld(t, { freePct = 50, slots = 4, config = {} } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "trantor-run-")));
  const at = (...parts) => join(dir, ...parts);
  const put = (path, text, mode) => {
    mkdirSync(dirname(at(path)), { recursive: true });
    writeFileSync(at(path), text);
    if (mode) chmodSync(at(path), mode);
  };
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  put("bin/ssh", SSH.replace("WORLD", JSON.stringify(dir)), 0o755);
  // A login shell that is chatty, as some are.
  put("bin/login", '#!/bin/sh\necho "welcome to buildbox"\nshift\nexec /bin/sh -c "$1"\n', 0o755);
  put("bin/trantor", `#!/bin/sh\nif [ "$HOME" = '${at("there")}' ]; then cat '${at("self.json")}'; else cat '${at("self-here.json")}'; fi\n`, 0o755);
  put("bin/uname", "#!/bin/sh\necho Linux\n", 0o755);
  put("self.json", `${JSON.stringify({ ok: true, machine: "buildbox", health: { machine: "buildbox", memTotal: 16 * GB, memPressurePct: 100 - freePct } })}\n`);
  put("self-here.json", `${JSON.stringify({ ok: true, machine: "laptop", health: { machine: "laptop", memTotal: 16 * GB, memPressurePct: 20 } })}\n`);
  put("here/.agent-bus/config.json", JSON.stringify({ machineLabel: "laptop", seatMachine: "buildbox", heavyGateSlots: slots,
    machines: { buildbox: { name: "Build box", ssh: "buildbox" } }, ...config }));
  put("there/.agent-bus/config.json", JSON.stringify({ machineLabel: "buildbox", heavyGateSlots: slots }));
  const env = drillEnv({ HOME: at("here"), AGENT_BUS_DIR: at("here/.agent-bus"), RELAY_DATA_DIR: at("here/.agent-bus"), RELAY_PROJECT: "demo",
    RELAY_URL: "http://127.0.0.1:1",   // inert unless a test points CREW_HUB/RELAY_URL at a stub
    PATH: `${at("bin")}:${dirname(process.execPath)}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  delete env.TRANTOR_HEAVY_GATE_HELD;
  delete env.TRANTOR_HEAVY_GATE_BUS_DIR;
  const git = (...args) => spawnSync("git", ["-C", at("project"), ...args], { env, encoding: "utf8" });
  mkdirSync(at("project"));
  git("init", "-qb", "main");
  put("project/.gitignore", "node_modules\nignored.txt\n");
  function start(args, { cwd = "project", extra = {} } = {}) {
    const child = spawn(process.execPath, [CLI, "run", ...args], { cwd: at(cwd), env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
    const seen = { out: "", err: "" };
    child.stdout.on("data", chunk => { seen.out += chunk; });
    child.stderr.on("data", chunk => { seen.err += chunk; });
    const done = new Promise(resolve => child.on("close", (code, signal) => resolve({ code, signal, ...seen })));
    return { child, seen, done };
  }
  const runs = at("there/.agent-bus/runs");
  return { dir, at, put, git, env, start, runs,
    run: (args, options) => start(args, options).done,
    has: path => existsSync(at(path)),
    read: path => readFileSync(at(path), "utf8"),
    /** The one folder of the checkout on the other machine. */
    folder: () => join(runs, readdirSync(runs).find(name => /^demo-[0-9a-f]{12}$/.test(name))),
    tree() { return join(this.folder(), "tree"); },
    pidIn: async path => {
      await eventually(() => existsSync(at(path)) && readFileSync(at(path), "utf8").trim(), path);
      return Number(readFileSync(at(path), "utf8"));
    } };
}

/** A command that writes its own number and that of a child which left its group and ignores SIGTERM. */
export function stayer(world) {
  const child = `process.on("SIGTERM",()=>{});require("fs").writeFileSync(${JSON.stringify(world.at("left.pid"))},String(process.pid));setInterval(()=>{},1e6)`;
  world.put("project/stay.mjs", `import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { detached: true, stdio: "ignore" }).unref();
const left = ${JSON.stringify(world.at("left.pid"))};
writeFileSync(${JSON.stringify(world.at("runner.pid"))}, String(process.ppid));
setInterval(() => { if (existsSync(left)) { writeFileSync(${JSON.stringify(world.at("job.pid"))}, String(process.pid)); console.log("up"); if (process.argv[2] === "leave") process.exit(4); } }, 50);
`);
}
