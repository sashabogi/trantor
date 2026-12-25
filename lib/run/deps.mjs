// #18253: the packages a synced project needs, installed when its lockfile or the Node version changed.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, relative } from "node:path";
import { endOfFile } from "../seat-checks/process.mjs";

const LOCKS = [
  ["pnpm-lock.yaml", "pnpm", () => ["install", "--frozen-lockfile"]],
  ["package-lock.json", "npm", () => ["ci"]],
  ["npm-shrinkwrap.json", "npm", () => ["ci"]],
  ["yarn.lock", "yarn", text => ["install", /^# yarn lockfile v1$/m.test(text) ? "--frozen-lockfile" : "--immutable"]],
];
const SHOWN_BYTES = 6000;

/** The lockfile that counts for a command: the nearest one from its folder up to the project's root. */
export function findLock(tree, cwd) {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const found = LOCKS.find(([name]) => existsSync(join(dir, name)));
    if (found) {
      const [name, tool, args] = found, text = readFileSync(join(dir, name), "utf8");
      return { dir, name, tool, args: args(text), text };
    }
    if (dir === tree || dir === dirname(dir)) return null;
  }
}

const onPath = (tool, env) => (env.PATH || "").split(delimiter).some(dir => dir && existsSync(join(dir, tool)));

// Node ships corepack, which provides pnpm and yarn where nobody installed them.
function withTool(tool, env, folder) {
  const bin = join(folder, "bin");
  const wider = { ...env, PATH: `${env.PATH}${delimiter}${bin}`, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" };
  if (onPath(tool, env)) return env;
  if (!onPath(tool, wider) && onPath("corepack", env)) {
    mkdirSync(bin, { recursive: true });
    spawnSync("corepack", ["enable", "--install-directory", bin, tool], { env, timeout: 30_000, stdio: "ignore" });
  }
  return onPath(tool, wider) ? wider : null;
}

/** Installs if needed. Gives the environment for the job, and the failed result when there is no use in going on. */
export async function installDeps({ folder, tree, cwd, env, run, say }) {
  const lock = findLock(tree, cwd);
  if (!lock) return { env };
  const ready = withTool(lock.tool, env, folder);
  if (!ready) return { env, failed: { code: 127, error: `${lock.name} needs ${lock.tool}, which is not installed on this machine` } };
  const place = relative(tree, lock.dir) || ".", stampPath = join(folder, "deps.json"), logPath = join(folder, "install.log");
  let stamps = {};
  try { stamps = JSON.parse(readFileSync(stampPath, "utf8")); } catch { /* first run */ }
  const node = process.versions.node.split(".")[0];
  const stamp = createHash("sha256").update(`${node}\0${lock.name}\0${lock.text}`).digest("hex");
  // Yarn can work without node_modules, so its absence says nothing there.
  if (stamps[place] === stamp && (lock.tool === "yarn" || existsSync(join(lock.dir, "node_modules")))) return { env: ready };
  const why = stamps[place] ? "the lockfile, the Node version or node_modules changed" : "first run";
  say(`installing packages with ${[lock.tool, ...lock.args].join(" ")} (${why})`);
  delete stamps[place];
  writeFileSync(stampPath, JSON.stringify(stamps));
  const log = openSync(logPath, "w", 0o600);
  const result = await run([lock.tool, ...lock.args], { cwd: lock.dir, env: { ...ready, CI: "true" }, stdio: ["ignore", log, log] });
  closeSync(log);
  if (result.cut) return { env: ready, failed: result };
  if (result.code !== 0) {
    process.stderr.write(`${endOfFile(logPath, SHOWN_BYTES).trimEnd()}\n`);
    return { env: ready, failed: { ...result, error: `installing packages failed with exit code ${result.code}, so the command did not run` } };
  }
  rmSync(logPath, { force: true });
  writeFileSync(stampPath, JSON.stringify({ ...stamps, [place]: stamp }));
  return { env: ready };
}
