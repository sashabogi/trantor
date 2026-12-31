import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { asRecord, asString } from "./decode.mjs";
import { checkoutFor, isProjectId, localProjectNames, readConfig, resolveHubInfo } from "./project.mjs";
import { shellQuote } from "../bin/crew/core.mjs";

import { gitProbe } from "./machine-setup/git.mjs";
import { machineSshArgs } from "./machine-ssh-config.mjs";

export const CHECK_STEPS = ["reachable", "hostKey", "login", "os", "git", "node", "trantor", "herdr", "hub", "heartbeat", "disk", "agents", "projects"];
const ROUTE = /^(?:[a-zA-Z0-9_.-]+@)?[a-zA-Z0-9][a-zA-Z0-9.:-]*$/;
const AGENTS = ["claude", "codex", "kimi", "opencode"];
const LIMIT = 256 * 1024;
// One answer of the other machine; what Trantor says about itself grows with the projects.
const FIELD_LIMIT = 8192, SELF_LIMIT = 64 * 1024;
export const LOCAL_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
// #18435: remote CLIs older than the machine-manage slice report hubs but no per-project presence;
// show lists those hub projects with this present value.
export const OLD_REMOTE_PROJECT_PRESENT = null;
const NONE = "No action is needed.";
const quote = shellQuote;

function safeHub(value) {
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
    return url.origin;
  } catch { return null; }
}
// The app offers every project of this computer at once.
const PROJECT_LIMIT = 200;
export function checkProjects(projects) {
  if (!Array.isArray(projects) || projects.length > PROJECT_LIMIT || projects.some(p => !asString(p) || !isProjectId(p))) throw new Error(`Name at most ${PROJECT_LIMIT} valid projects with --project.`);
  return [...new Set(projects)];
}
// A checkout exists only with a commit: a .git left by an interrupted copy is not a checkout.
function hasCommit(path) {
  // A linked worktree has a file here, and git only makes one from a repository with a commit.
  try { if (statSync(join(path, ".git")).isFile()) return true; } catch { return false; }
  try { if (readdirSync(join(path, ".git", "refs", "heads")).length) return true; } catch { /* Not a plain repository. */ }
  try { return statSync(join(path, ".git", "packed-refs")).size > 0; } catch { return false; }
}
// Used by machine self on updated hosts; older hosts still return their existing health sample.
// Without --project every configured project is listed with its checkout state, up to PROJECT_LIMIT, and every
// other checkout in the projects folder: one hub address for all needs no entry per project. `listed` says that
// this answer is the whole list, because an older CLI sends an empty one whatever is there.
export function machineCheckData(projects = []) {
  projects = checkProjects(projects);
  const config = readConfig();
  const hubs = asRecord(config.hubs) || {}, folders = asRecord(config.projectFolders) || {};
  const present = project => { const path = checkoutFor(project); return !!path && existsSync(join(path, ".git")) && hasCommit(path); };
  const configured = projects.length ? [] : [...new Set([...Object.keys(hubs), ...Object.keys(folders), ...localProjectNames().filter(present)])].filter(isProjectId).slice(0, PROJECT_LIMIT);
  const names = projects.length ? projects : configured;
  const hubRows = (names.length ? names : [""]).map(project => {
    const info = resolveHubInfo(project);
    return { project, address: info.via === "default" ? null : safeHub(info.url), configured: info.via !== "default" };
  });
  return { hubs: hubRows, listed: !projects.length, projects: names.map(project => ({ project, present: present(project) })) };
}
export function runCheckCommand(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 30_000, maxBuffer: LIMIT });
  if (result.error || result.status !== 0) throw new Error((result.stderr || result.error?.message || "SSH check failed").slice(0, LIMIT));
  return result.stdout;
}
const FRAME = `
export LC_ALL=C
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export PATH
limit=${FIELD_LIMIT}
capture() {
  field=$1
  shift
  value=$( ( "$@" 2>/dev/null; printf '\\nCHECK_EXIT_%s' "$?" ) | head -c "$((limit + 1))" )
  printf 'CHECK\\t%s\\t' "$field"
  printf '%s' "$value" | base64 | tr -d '\\r\\n'
  printf '\\n'
}
`;
function inventory(projects) {
  return `${FRAME}
capture os uname -s
capture arch uname -m
case "$(uname -s)" in
  Darwin) capture memory sysctl -n hw.memsize ;;
  Linux) capture memory sh -c 'awk "/^MemTotal:/ {print \\$2 * 1024}" /proc/meminfo' ;;
esac
capture disk sh -c 'df -Pk "$HOME" | awk "END {print \\$4 * 1024}"'
${gitProbe}
# Setup looks here first, so another Git than Apple's counts too. Everything else is what the login shell finds.
setup_git() ( PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"; git_works )
capture git setup_git
capture git_install git_install_command
capture node node --version
capture trantor trantor --version
capture herdr herdr --version
limit=${SELF_LIMIT}
capture self trantor machine self --json --check-data ${projects.map(p => `--project ${quote(p)}`).join(" ")}
limit=${FIELD_LIMIT}
capture heartbeat trantor machine heartbeat status --json
# An older CLI takes "disk job" for a whole disk scan, which outlasts this check. Its help says if it knows the command.
diskjob_field() { trantor disk --help 2>/dev/null | grep -q 'trantor disk job' || return 127; trantor disk job --json; }
limit=1024
capture diskjob diskjob_field
limit=${FIELD_LIMIT}
${AGENTS.map(agent => `capture agent_${agent} sh -c 'command -v ${agent} >/dev/null'`).join("\n")}
claude_auth() {
  claude auth status --json 2>/dev/null | sed -n -e 's/.*"loggedIn"[[:space:]]*:[[:space:]]*true.*/true/p' -e 's/.*"loggedIn"[[:space:]]*:[[:space:]]*false.*/false/p'
}
codex_auth() {
  auth_status=$(codex login status 2>&1)
  auth_code=$?
  case "$auth_status" in
    'Logged in'*) [ "$auth_code" -eq 0 ] && printf true ;;
    'Not logged in'*) printf false ;;
    *) printf unknown ;;
  esac
}
capture auth_claude claude_auth
capture auth_codex codex_auth
kimi_auth() {
  for file in "$HOME"/.kimi-code/credentials/kimi-code*.json; do
    [ -f "$file" ] || continue
    if grep -qE '"(access|refresh)_token"[[:space:]]*:[[:space:]]*"[^"]+' "$file" 2>/dev/null; then printf true; return; fi
  done
  printf false
}
capture auth_kimi kimi_auth
`;
}
function frames(raw, allowed) {
  if (!asString(raw) || Buffer.byteLength(raw) > LIMIT) throw new Error("Invalid machine check output");
  const result = Object.create(null);
  for (const line of raw.trim().split("\n")) {
    const match = /^CHECK\t([a-z_0-9]+)\t([A-Za-z0-9+/]*={0,2})$/.exec(line);
    if (!match || !allowed.includes(match[1]) || Object.hasOwn(result, match[1])) throw new Error("Invalid machine check output");
    const decoded = Buffer.from(match[2], "base64").toString("utf8");
    const end = /\nCHECK_EXIT_(\d{1,3})$/.exec(decoded);
    if (!end || decoded.length > (match[1] === "self" ? SELF_LIMIT : FIELD_LIMIT)) throw new Error("Invalid machine check output");
    result[match[1]] = { code: Number(end[1]), text: decoded.slice(0, end.index).trim() };
  }
  return result;
}
function json(frame) {
  if (frame?.code !== 0) return null;
  try { return asRecord(JSON.parse(frame.text)); } catch { return null; }
}
function version(frame) {
  if (frame?.code !== 0) return null;
  return /^(?:[a-zA-Z -]+ )?v?(\d{1,5}\.\d{1,5}(?:\.\d{1,5})?(?:-[a-zA-Z0-9.-]+)?)$/.exec(frame.text)?.[1] || null;
}
function older(a, b) {
  const x = a.split(/[.-]/).slice(0, 3).map(Number), y = b.split(/[.-]/).slice(0, 3).map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}
function healthSample(frame) {
  const data = json(frame), health = asRecord(data?.health);
  if (!/^[a-z0-9][a-z0-9._-]{0,119}$/i.test(asString(data?.machine) || "") || health?.machine !== data.machine || !Number.isFinite(health.memTotal) || health.memTotal <= 0) return null;
  const sample = { machine: data.machine, health: { machine: data.machine } };
  for (const key of ["cpuPct", "load5Pct", "memUsed", "memTotal", "cores", "memPressurePct", "swapUsed", "swapTotal", "diskFree", "diskTotal", "ts"]) {
    if (Number.isFinite(health[key]) && health[key] >= 0) sample.health[key] = health[key];
  }
  return sample;
}
function number(frame) {
  const n = Number(frame?.text);
  return frame?.code === 0 && Number.isFinite(n) && n > 0 ? n : null;
}
function sshArgs(route, script, sshConfig) {
  return [...(sshConfig ? ["-F", sshConfig] : machineSshArgs(route, [])), "-v", "-T",
    ...["BatchMode=yes", "ConnectTimeout=10", "ConnectionAttempts=1", "StrictHostKeyChecking=yes", "UpdateHostKeys=no", "ControlMaster=no", "ControlPath=none", "ClearAllForwardings=yes", "PermitLocalCommand=no", "RemoteCommand=none", "RequestTTY=no", "PreferredAuthentications=publickey", "PasswordAuthentication=no", "KbdInteractiveAuthentication=no", "ServerAliveInterval=5", "ServerAliveCountMax=2"].flatMap(option => ["-o", option]),
    route, `exec "\${SHELL:-/bin/sh}" -lc ${quote(`exec /bin/sh -c ${quote(script)}`)}`];
}
export function checkMachine(route, run = runCheckCommand, { sshConfig, projects = [], allProjects = false, localVersion = LOCAL_VERSION } = {}) {
  if (!asString(route) || !ROUTE.test(route) || route.length > 255) throw new Error("Enter one SSH destination, such as user@device. Configure keys and ports in SSH config.");
  projects = checkProjects(projects);
  const steps = CHECK_STEPS.map(id => ({ id, state: "waiting", detail: "An earlier step must finish first.", next: "Complete the earlier step, then check again." }));
  const report = { route, checkedAt: Date.now(), steps };
  const set = (id, state, detail, next = NONE, extra = {}) => Object.assign(steps.find(s => s.id === id), { state, detail, next }, extra);
  let user = route.includes("@") ? route.split("@")[0] : "unknown", port = "22";
  try {
    const config = run("ssh", [...(sshConfig ? ["-F", sshConfig] : machineSshArgs(route, [])), "-G", route], { timeout: 10_000, maxBuffer: LIMIT });
    if (asString(config) && config.length <= LIMIT) {
      user = /^user ([a-zA-Z0-9_.-]{1,80})$/m.exec(config)?.[1] || user;
      port = /^port (\d{1,5})$/m.exec(config)?.[1] || port;
    }
  } catch { /* The SSH attempt can still identify the failed step. */ }
  const loginDetail = () => `User: ${user}; ${route.includes("@") ? "user named in route" : "no user in route"}.`;
  let raw;
  try { raw = run("ssh", sshArgs(route, inventory(projects), sshConfig), { timeout: 30_000, maxBuffer: LIMIT }); }
  catch (error) {
    const message = String(error.message).slice(0, LIMIT);
    user = /Authenticating to .* as '([a-zA-Z0-9_.-]{1,80})'/.exec(message)?.[1] || /(?:^|\n)([a-zA-Z0-9_.-]{1,80})@[^:]+: Permission denied/.exec(message)?.[1] || user;
    if (/REMOTE HOST IDENTIFICATION HAS CHANGED|REVOKED HOST KEY|Offending .* key/i.test(message)) {
      set("reachable", "ok", `SSH answers on port ${port}.`);
      set("hostKey", "failed", "The saved host key changed or was revoked.", "Verify the machine identity with its owner before repairing the saved host key.");
    } else if (/No .* host key is known|authenticity of host .* can't be established/i.test(message)) {
      set("reachable", "ok", `SSH answers on port ${port}.`);
      set("hostKey", "missing", "This host key is new.", "Verify the host key with the machine owner and save it with SSH before checking again.");
    } else if (/Permission denied|authentication failed|too many authentication failures/i.test(message)) {
      set("reachable", "ok", `SSH answers on port ${port}.`);
      set("hostKey", "ok", "The saved host key matches.");
      set("login", "failed", `${loginDetail()} Our key was not accepted.`, "Use your remote login name (user@host) and set up an SSH key authorized on that machine.");
    } else if (/host key verification failed/i.test(message)) {
      set("reachable", "ok", `SSH answers on port ${port}.`);
      set("hostKey", "failed", "SSH could not verify the host key.", "Verify the machine identity and repair the saved host key before checking again.");
    } else if (/Authenticated to |Sending command:/.test(message)) {
      set("reachable", "ok", `SSH answers on port ${port}.`);
      set("hostKey", "ok", "The saved host key matches.");
      set("login", "ok", `${loginDetail()} Our key was accepted.`);
      set("os", "failed", "The remote inventory did not finish within its limit.", "Check the remote shell and installed tools, then retry.");
    } else {
      set("reachable", /refused|timed out|ETIMEDOUT|resolve|unreachable|no route/i.test(message) ? "missing" : "unknown", `Cannot reach SSH on port ${port}.`, "Enable Remote Login in System Settings > General > Sharing > Remote Login, or enable Tailscale SSH, and check the device and tailnet route.");
    }
    return report;
  }
  set("reachable", "ok", `SSH answers on port ${port}.`);
  set("hostKey", "ok", "The saved host key matches.");
  set("login", "ok", `${loginDetail()} Our key was accepted.`);
  let data;
  try { data = frames(raw, ["os", "arch", "memory", "disk", "git", "git_install", "node", "trantor", "herdr", "self", "heartbeat", "diskjob", "auth_claude", "auth_codex", "auth_kimi", ...AGENTS.map(a => `agent_${a}`)]); }
  catch { set("os", "failed", "The remote check returned invalid or oversized data.", "Check the remote login shell output and retry."); return report; }
  const os = data.os?.text, arch = data.arch?.text, mem = number(data.memory), disk = number(data.disk);
  if (data.os?.code !== 0 || !["Darwin", "Linux"].includes(os)) {
    set("os", "failed", "The operating system is not supported or could not be read.", "Use a machine running macOS or Linux."); return report;
  }
  const processor = /^[a-zA-Z0-9_ -]{1,40}$/.test(arch || "") ? arch : "unknown";
  set("os", mem && disk && processor !== "unknown" ? "ok" : "unknown", `${os === "Darwin" ? "macOS" : "Linux"}, ${processor}; memory ${mem ?? "unknown"} bytes; free disk ${disk ?? "unknown"} bytes.`, mem && disk ? NONE : "Check memory and free disk on the machine.", { platform: os === "Darwin" ? "darwin" : "linux", arch: processor, memory: mem, diskFree: disk });
  const gitCommand = data.git_install?.text || (os === "Darwin" ? "xcode-select --install" : "Install the git package with this Linux distribution’s package manager");
  const gitMissing = os === "Darwin" ? "Git is missing on this Mac. On that Mac, open Terminal, run xcode-select --install and click Install. Then try again." : `Git is missing on this Linux machine. On that machine, run ${gitCommand}. Then try again.`;
  set("git", data.git?.code === 0 ? "ok" : "missing", data.git?.code === 0 ? "Git works on this machine." : gitMissing, data.git?.code === 0 ? NONE : gitCommand);
  for (const tool of ["node", "trantor", "herdr"]) {
    const frame = data[tool], v = version(frame);
    if (frame?.code === 127) {
      set(tool, "missing", `${tool} is missing from the remote login shell.`, `Install ${tool === "node" ? "Node.js" : tool === "trantor" ? "the Trantor CLI" : "herdr"} on that machine and make sure it is on PATH.`);
    } else if (tool === "trantor" && !healthSample(data.self)) {
      set(tool, "failed", "Trantor cannot provide a valid machine self report.", "Update Trantor on that machine, then retry."); return report;
    } else if (!v) {
      set(tool, "unknown", `${tool} version could not be read.`, `Check ${tool} --version on that machine.`);
    } else {
      const update = tool === "trantor" && older(v, localVersion);
      set(tool, "ok", update ? `Trantor ${v}; local version ${localVersion}.` : `${tool} ${v}.`, update ? "Update Trantor on that machine with npm install -g trantor." : NONE, { version: v });
    }
  }
  const sample = healthSample(data.self);
  if (sample) sample.health.platform = os === "Darwin" ? "darwin" : "linux";
  if (sample) Object.assign(report, sample, { versions: ["node", "trantor", "herdr"].map(t => version(data[t]) ? data[t].text : `${t} ${data[t]?.code === 127 ? "missing" : "unknown"}`).join(" · ") });
  const metadata = asRecord(json(data.self)?.check);
  const hubs = metadata?.hubs;
  const hubsInvalid = !Array.isArray(hubs) || !hubs.length || hubs.length > PROJECT_LIMIT || hubs.some(h => !asRecord(h) || ![true, false].includes(h.configured) || (!asString(h.project) && h.project !== "") || (h.project !== "" && !isProjectId(h.project)) || (h.address !== null && !safeHub(h.address)));
  if (hubsInvalid) {
    set("hub", "unknown", "The remote Trantor does not report hub configuration.", "Update Trantor there to inspect its hub configuration.");
  } else if (hubs.some(h => !h.configured || !h.address)) {
    set("hub", "missing", "A hub address is missing or is not a plain HTTP or HTTPS origin.", "Pin each project to a hub address reachable from that machine.", { hubs: hubs.map(h => ({ project: h.project, configured: h.configured, address: h.address })) });
  } else {
    const addresses = [...new Set(hubs.map(h => safeHub(h.address)))];
    let replies;
    try {
      const script = FRAME + addresses.map((address, i) => `capture hub_${i} curl -q --silent --output /dev/null --max-time 3 --connect-timeout 2 --write-out '%{http_code}' -- ${quote(address + "/health")}`).join("\n");
      replies = frames(run("ssh", sshArgs(route, script, sshConfig), { timeout: 30_000, maxBuffer: LIMIT }), addresses.map((_, i) => `hub_${i}`));
    } catch (error) {
      if (/REMOTE HOST IDENTIFICATION HAS CHANGED|REVOKED HOST KEY|Offending .* key/i.test(String(error.message))) {
        set("hostKey", "failed", "The saved host key changed or was revoked.", "Verify the machine identity with its owner before repairing the saved host key.");
        for (const step of steps.slice(2)) Object.assign(step, { state: "waiting", detail: "The host key must be verified first.", next: "Verify the machine identity before checking again." });
        delete report.machine; delete report.health; delete report.versions;
        return report;
      }
      set("hub", "failed", "The hub check did not complete from the remote machine.", "Check the remote route to its hub and retry.");
    }
    const reachable = addresses.every((_, i) => replies[`hub_${i}`]?.code === 0 && /^[1-5]\d\d$/.test(replies[`hub_${i}`].text));
    const unavailable = addresses.some((_, i) => replies[`hub_${i}`]?.code === 127);
    set("hub", reachable ? "ok" : unavailable ? "unknown" : "failed", reachable ? `Hub reachable: ${addresses.join(", ")}.` : "A hub could not be reached from the machine.", reachable ? NONE : "Check curl and the remote route to the configured hub.", { addresses, hubs: hubs.map(h => ({ project: h.project, configured: h.configured, address: h.address })) });
  }
  const beat = json(data.heartbeat);
  if (beat?.state === "healthy" && beat.installed === true && beat.running === true) set("heartbeat", "ok", "The heartbeat service has a recent successful beat.");
  else if (beat?.installed === false) set("heartbeat", "missing", "The heartbeat service is not installed.", "Run trantor machine heartbeat install --project <project> on that machine.");
  else if (beat?.installed === true) set("heartbeat", "failed", "The heartbeat service is stopped or has no recent successful beat.", "Check trantor machine heartbeat status on that machine.");
  else set("heartbeat", "unknown", "Heartbeat status could not be read.", "Check trantor machine heartbeat status on that machine.");
  const diskJob = json(data.diskjob);
  if (data.diskjob?.code === 127) set("disk", "unknown", "This machine's Trantor has no disk job command.", "Update Trantor on that machine to inspect the disk job.");
  else if (diskJob?.installed === true && diskJob?.running === true) set("disk", "ok", `The hourly disk job is installed and running (${diskJob.detail || "loaded"}).`);
  else if (diskJob?.installed === true) set("disk", "missing", `The disk job is installed but not running: ${diskJob.detail || "not loaded"}. Its machine heartbeat runs the janitor once an hour instead.`, "No action is needed while the heartbeat step is healthy; with a logged-in session, trantor disk install loads the LaunchAgent.");
  else if (diskJob?.installed === false) set("disk", "missing", "The hourly disk job is not installed on this machine.", "Run trantor disk install on that machine. Without a login session its heartbeat runs the janitor hourly.");
  else set("disk", "unknown", "Disk job status could not be read.", "Check trantor disk job --json on that machine.");
  const agents = AGENTS.map(id => {
    const installed = data[`agent_${id}`]?.code === 0 ? true : [1, 127].includes(data[`agent_${id}`]?.code) ? false : null;
    const auth = data[`auth_${id}`];
    const signedIn = installed && auth?.code === 0 && ["true", "false"].includes(auth.text) ? auth.text === "true" : null;
    return { id, installed, signedIn };
  });
  const installed = agents.filter(a => a.installed);
  const agentState = agents.every(a => a.installed === false) || installed.some(a => a.signedIn === false) ? "missing" : installed.length && installed.every(a => a.signedIn === true) && agents.every(a => a.installed !== null) ? "ok" : "unknown";
  set("agents", agentState, agents.map(a => `${a.id}: ${a.installed === true ? a.signedIn === true ? "installed, signed in" : a.signedIn === false ? "installed, signed out" : "installed, sign-in unknown" : a.installed === false ? "not installed" : "unknown"}`).join("; ") + ".", agentState === "ok" ? NONE : "Check sign-in in each installed agent CLI on that machine.", { agents });
  const found = metadata?.projects;
  if (!projects.length && !allProjects) set("projects", "ok", "No projects were requested.", NONE, { projects: [] });
  else if (projects.length) {
    if (!Array.isArray(found) || found.length > PROJECT_LIMIT || projects.some(p => !found.some(f => f?.project === p && [true, false].includes(f.present)))) set("projects", "unknown", "The remote Trantor does not report project checkouts.", "Update Trantor there to inspect project checkouts.");
    else {
      const rows = projects.map(project => ({ project, present: found.find(f => f.project === project).present }));
      const missing = rows.filter(p => !p.present).map(p => p.project);
      set("projects", missing.length ? "missing" : "ok", rows.map(p => `${p.project}: ${p.present ? "checkout found" : "checkout missing"}`).join("; ") + ".", missing.length ? "Clone the missing projects into the configured projects folder." : NONE, { projects: rows });
    }
  } else {
    const rowsValid = Array.isArray(found) && found.length <= PROJECT_LIMIT && found.every(f => asRecord(f) && asString(f?.project) && (f.project === "" || isProjectId(f.project)) && [true, false].includes(f.present));
    if (rowsValid && (found.length || metadata.listed === true)) {
      const rows = found.map(f => ({ project: f.project, present: f.present }));
      const missing = rows.filter(r => !r.present).map(r => r.project);
      set("projects", missing.length ? "missing" : "ok", rows.length ? `${rows.length} projects on that machine; ${rows.length - missing.length} with a checkout.` : "No projects are on that machine.", missing.length ? "Copy the missing projects into the configured projects folder." : NONE, { projects: rows });
    } else {
      // A remote CLI from before the machine-manage slice reports hubs but no project rows.
      const hubProjects = hubsInvalid ? [] : hubs.filter(h => asString(h.project) && isProjectId(h.project));
      if (hubProjects.length) set("projects", "unknown", "The remote Trantor does not report project checkouts; listing the projects of its hubs.", "Update Trantor on that machine to inspect project checkouts.", { projects: hubProjects.map(h => ({ project: h.project, present: OLD_REMOTE_PROJECT_PRESENT })) });
      else set("projects", "unknown", "The remote Trantor does not report project checkouts.", "Update Trantor on that machine to inspect project checkouts.", { projects: [] });
    }
  }
  return report;
}
