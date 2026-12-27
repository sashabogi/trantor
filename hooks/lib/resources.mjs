// trantor — resource inventory (INTERSESSION-OPS-CONTRACT #4214). PURE DETECTION of crew rows, live
// runners, cmux workspaces and dev servers. Provably dead = no process AND no heartbeat AND no owning
// session; nothing here ever kills a process (cleanDead() only prunes tracking rows). Contract-frozen:
// every export is fail-silent and every subprocess has a ≤2s timeout, because hooks run inside the tool loop.
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { herdrTracking } from "../../lib/herdr-tracking.mjs";
import { gitRoot } from "../../lib/project.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));            // <pkg>/hooks/lib
const PKGROOT = join(HERE, "..", "..");
const CMUX_APP_BIN = "/Applications/cmux.app/Contents/Resources/bin/cmux";
const TIMEOUT = 2000;                                            // contract: every subprocess ≤2s
const OPENCODE_BACKED = new Set(["glm", "deepseek", "qwen", "openrouter", "dsh", "opencode"]);

const busDir = () => process.env.RELAY_DATA_DIR || join(homedir(), ".agent-bus");

function opencodeDefaultModel() {
  try {
    const home = process.env.HOME || homedir();
    const configDir = process.env.XDG_CONFIG_HOME || join(home, ".config");
    const config = JSON.parse(readFileSync(join(configDir, "opencode", "opencode.json"), "utf8"));
    const model = config?.model;
    return /^[^\s/]+\/[^\s/]+$/.test(model) ? String(model) : "";
  } catch { return ""; }
}

// Run a subprocess, return stdout; "" on ANY failure (missing binary, nonzero exit, timeout).
function run(cmd, args, env = {}) {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8", timeout: TIMEOUT,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, ...env },
    });
  } catch { return ""; }
}

// Same, but reports ENOENT separately so callers can fall back to an alternate binary path
// WITHOUT masking a real failure of a binary that exists (a cmux that ran and said "socket off"
// must yield [], not trigger a retry against a second cmux).
function runMaybeMissing(cmd, args, env = {}) {
  try {
    return { out: execFileSync(cmd, args, {
      encoding: "utf8", timeout: TIMEOUT,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, ...env },
    }), missing: false };
  } catch (e) { return { out: "", missing: e && e.code === "ENOENT" }; }
}

// ~/.agent-bus/crew-windows.txt → [{project,kind,agent,handle}]. Row schema (crew.mjs v3):
// PROJECT<TAB>KIND<TAB>AGENT<TAB>HANDLE, KIND ∈ win|attach|tmux|cmux|cmuxws. Legacy v2 rows are
// bare AGENT<TAB>WID (2 fields, no project) → {project:"",kind:"win"}. Anything else is skipped.
export function listCrewRows() {
  try {
    const f = join(busDir(), "crew-windows.txt");
    if (!existsSync(f)) return [];
    const out = [];
    for (const line of readFileSync(f, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const p = line.split("\t");
      if (p.length >= 4) out.push({ project: p[0], kind: p[1], agent: p[2], handle: p[3] });
      else if (p.length === 2 && p[0]) out.push({ project: "", kind: "win", agent: p[0], handle: p[1] });
    }
    return out;
  } catch { return []; }
}

// Parse `ps -axo pid=,command=` once; shared by liveRunners() and devServers().
function psTable() {
  const out = run("ps", ["-axo", "pid=,command="]);
  const rows = [];
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\S.*)$/);
    if (m) rows.push({ pid: Number(m[1]), cmd: m[2] });
  }
  return rows;
}

// Live crew-runner processes → [{pid,agent,dir,model}]. dir is the LAST argv, so the regex anchors on
// end-of-string; project match is EXACT equality on the lib/project.mjs resolution (…/proj must not match …/proj2).
export function liveRunners(project = null) {
  try {
    const out = [];
    const globalModel = opencodeDefaultModel();
    for (const { pid, cmd } of psTable()) {
      const m = cmd.match(/crew-runner\.mjs\s+(\S+)\s+(\S+)\s*$/);
      if (!m) continue;
      const [, agent, dir] = m;
      if (project != null) {
        const name = basename(gitRoot(dir) || dir);
        if (name !== project) continue;
      }
      // CREW_MODEL is fixed for the runner lifetime. Read only that named environment field —
      // never return the rest of `ps eww`, which can contain provider credentials.
      const envLine = run("ps", ["eww", "-p", String(pid), "-o", "command="]);
      const pinnedModel = (envLine.match(/(?:^|\s)CREW_MODEL=([^\s]*)/) || [])[1] || "";
      const base = agent.split(":").pop().replace(/-\d+$/, "");
      const defaultModel = OPENCODE_BACKED.has(base) ? globalModel : "";
      const model = pinnedModel || defaultModel;
      const modelSource = pinnedModel ? "crew" : (defaultModel ? "opencode-global" : "cli-default");
      out.push({ pid, agent, dir, model, modelSource });
    }
    return out;
  } catch { return []; }
}

// Open cmux workspaces → [{id,title}] via `cmux workspace list --json` (CMUX_QUIET=1). The socket
// may be off or cmux uninstalled — both are []. The CLI can print notice chatter before the JSON,
// so parse from the first [ or { (same trick as crew.mjs).
export function cmuxWorkspaces() {
  try {
    let r = runMaybeMissing("cmux", ["workspace", "list", "--json"], { CMUX_QUIET: "1" });
    if (r.missing) r = runMaybeMissing(CMUX_APP_BIN, ["workspace", "list", "--json"], { CMUX_QUIET: "1" });
    if (!r.out) return [];
    const i = r.out.search(/[\[{]/);
    if (i < 0) return [];
    const o = JSON.parse(r.out.slice(i));
    const a = Array.isArray(o) ? o : (o.workspaces || []);
    if (!Array.isArray(a)) return [];
    return a
      .map(w => ({ id: String(w?.id ?? ""), title: String(w?.custom_title ?? w?.name ?? w?.title ?? "") }))
      .filter(w => w.id);
  } catch { return []; }
}

// Dev-ish processes (next dev | vite | npm run dev | tail -f) whose CWD is under dir →
// [{pid,cmd}]. CWD comes from `lsof -a -p <pid> -d cwd -Fn`. "Under" is anchored: cwd === dir or
// cwd starts with dir + path separator — never a bare prefix (…/proj must not swallow …/proj2).
const DEV_RE = /(?:^|\/)next\s+dev(?:\s|$)|(?:^|\s|\/)vite(?:\s|$)|\bnpm\s+run\s+dev\b|\btail\s+-f\b/;
export function devServers(dir) {
  try {
    if (!dir) return [];
    const root = String(dir).replace(/\/+$/, "");
    if (!root) return [];
    const out = [];
    for (const { pid, cmd } of psTable()) {
      if (!DEV_RE.test(cmd)) continue;
      const lsof = run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
      const cwd = (lsof.match(/^n(.+)$/m) || [])[1]?.replace(/\/+$/, "") || "";
      if (cwd && (cwd === root || cwd.startsWith(root + "/"))) out.push({ pid, cmd });
    }
    return out;
  } catch { return []; }
}

// Compose the full inventory. project=null → machine-wide; devServers only when a directory for
// the project is actually known (a live runner's dir, or our own cwd when it resolves to the
// project) — else [].
export function inventory(project = null) {
  try {
    const rows = listCrewRows();
    const runners = liveRunners(project);
    const workspaces = cmuxWorkspaces();
    let devs = [];
    if (project != null) {
      let dir = runners[0]?.dir || "";
      if (!dir) {
        const cwd = process.cwd();
        if (basename(gitRoot(cwd) || cwd) === project) dir = cwd;
      }
      if (dir) devs = devServers(dir);
    }
    return { rows, runners, workspaces, devServers: devs,
      herdr: rows.some(row => ["herdrws", "orch"].includes(row.kind)) ? herdrTracking() : null };
  } catch { return { rows: [], runners: [], workspaces: [], devServers: [] }; }
}

// The ONLY mutation: `node <pkgroot>/bin/crew.mjs prune` — drops crew-windows.txt rows whose
// handles are provably dead (never touches a process). RELAY_PROJECT is set when a project is
// given. Returns the command's stdout; "" on any failure.
export function cleanDead(project = null) {
  return run(process.execPath, [join(PKGROOT, "bin", "crew.mjs"), "prune"],
    project ? { RELAY_PROJECT: String(project) } : {});
}
