import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { configPath, readMachinesConfig, saveJoinedMachine, SSH_ROUTE, MACHINE_ID } from "../machines.mjs";
import { asFunction, asString } from "../decode.mjs";
import { checkMachine, checkProjects } from "../machine-check.mjs";
import { checkoutFor, resolveHubInfo } from "../project.mjs";
import { shellQuote as quote } from "../../bin/crew/core.mjs";
import { PREFIX, nodeScript, pathScript, removeShadowScript, verifyLoginScript, npmScript, herdrScript, configScript, supervisorScript } from "./scripts.mjs";
import { runCommand, sshOptions, guardedScript } from "./transport.mjs";
import { gitScript } from "./git.mjs";
import { reasonOf } from "./reason.mjs";
import { cleanupProjectsScript, existingCopiesScript } from "./registry.mjs";
import { setupProject } from "./projects.mjs";
import { machineProjectPresence } from "../machine-manage/projects.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const VERSION = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
export const SETUP_STEPS = ["git", "node", "path", "trantor", "herdr", "claude", "codex", "kimi", "projects", "config", "enroll", "services", "check"];
export function remoteHub(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("Configure a hub address reachable from the invited computer."); }
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("The hub address must be a plain HTTP or HTTPS origin.");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "::" || /^127\./.test(host) || /^0\./.test(host) || /^::ffff:(?:7f|0:)/.test(host)) throw new Error("A loopback hub address points at the new computer itself. Pin this project to the operator's reachable hub address first.");
  return url.origin;
}
export async function setupMachine(label, { projects = [], step = "", steps = [] } = {}, {
  config = readMachinesConfig(), env = process.env, run = runCommand, check = checkMachine,
  checkout = checkoutFor, hubInfo = resolveHubInfo, emit = () => {}, pack, projectResult, alreadyThere = new Set(),
  enroll = async options => {
    const integration = await import("../../bin/crew/remote-up.mjs");
    if (!asFunction(integration.enrollRemoteMachine)) throw new Error("Update the local CLI to include caller enrollment before repeating setup.");
    return integration.enrollRemoteMachine(options);
  },
  save = (label, entry, report) => {
    const file = configPath(env), current = readMachinesConfig(file).machines?.[label];
    if (!current || current.join?.id !== entry.join.id) throw new Error("The saved machine route changed during setup. Check its registry entry before retrying.");
    return saveJoinedMachine(label, { ...current, versions: report.versions || "", checkedAt: report.checkedAt }, file, report.machine);
  },
} = {}) {
  const invitedId = /^joined-[a-f0-9-]{36}$/.test(label || "") ? label.slice("joined-".length) : "";
  if (!config.machines?.[label] && invitedId) {
    const id = invitedId;
    const matches = Object.entries(config.machines ?? {}).filter(([, row]) => row.join?.id === id);
    if (matches.length === 1) label = matches[0][0];
  }
  let machine = config.machines?.[label];
  if (invitedId && machine?.join?.id !== invitedId) throw new Error("The saved invitation no longer belongs to this machine.");
  if (!machine?.join?.id || !SSH_ROUTE.test(machine.ssh || "")) throw new Error("Choose a saved machine added with machine invite.");
  if (step && !SETUP_STEPS.includes(step)) throw new Error(`Unknown setup step. Choose ${SETUP_STEPS.join(", ")}.`);
  if (steps.some(id => !SETUP_STEPS.includes(id))) throw new Error(`Unknown setup step. Choose ${SETUP_STEPS.join(", ")}.`);
  // steps selects several steps (machine update, add-projects); a single --step always re-checks.
  const selection = steps.length ? [...steps] : step ? [step, "check"] : null;
  if (selection?.some(id => ["projects", "config", "enroll", "services"].includes(id)) && !selection.includes("git")) selection.unshift("git");
  projects = checkProjects(projects);
  if (step === "enroll" && !projects.length) {
    const presence = await machineProjectPresence(label, { config, env, run });
    if (presence === null) throw new Error("The machine could not list its registered projects. Update Trantor there or name a project with --project.");
    projects = checkProjects([...presence].filter(([, present]) => present).map(([project]) => project));
    if (!projects.length) throw new Error("No projects are registered on this machine. Add a project before enrolling it.");
  }
  const plans = [], skipped = [];
  for (const project of projects) {
    const hub = remoteHub(hubInfo(project).url), directory = checkout(project);
    if (!directory) { skipped.push(`${project} has no folder on this computer`); continue; }
    try { await run("git", ["-C", directory, "rev-parse", "--verify", "HEAD"], { timeout: 30_000, env }); }
    catch { skipped.push(`${project} has no commit yet`); continue; }
    plans.push({ project, hub, checkout: directory });
  }
  projects = plans.map(row => row.project);
  let currentStep = "setup";
  const options = sshOptions(machine.ssh, config, env);
  const remote = async (script, { raw = false, timeout = 600_000, input } = {}) => {
    for (let attempt = 0; ; attempt++) {
      try { return await run("ssh", [...options, machine.ssh, input ? script : "/bin/sh -s"], {
        input: input ?? (raw ? script : guardedScript(script, timeout - 15_000, currentStep)), timeout, env,
      }); }
      catch (error) { if (!error.connectionLost || attempt >= 1) throw error; }
    }
  };
  let identityResolved = false;
  async function adoptIdentity() {
    try {
      const output = await remote('export PATH="$HOME/.local/bin:$PATH"; exec "$HOME/.local/bin/trantor" machine self --json\n', { raw: true, timeout: 30_000 });
      let self;
      try { self = JSON.parse(output); } catch { throw new Error("The machine did not return its routing ID. Repeat the trantor step first."); }
      if (self?.ok === false || !asString(self?.machine) || !MACHINE_ID.test(self.machine)) throw new Error("The machine returned an invalid routing ID.");
      const file = configPath(env), latest = readMachinesConfig(file), current = latest.machines?.[label];
      if (!current || current.join?.id !== machine.join.id || current.ssh !== machine.ssh) throw new Error("The saved machine route changed during setup.");
      if (self.machine !== label && Object.hasOwn(latest.machines, self.machine)) throw new Error("The machine routing ID is already used by another saved entry.");
      const changed = self.machine !== label;
      if (changed) saveJoinedMachine(label, current, file, self.machine);
      config.machines = readMachinesConfig(file).machines;
      label = savedLabel = self.machine;
      machine = config.machines[label];
      identityResolved = true;
      return changed;
    } catch (error) { error.setupIdentityFailed = true; throw error; }
  }
  async function installTrantor() {
    const repaired = await remote(pathScript);
    const cleaned = await remote(removeShadowScript);
    let directory;
    try {
      let archive;
      if (pack) archive = await pack();
      else {
        mkdirSync(join(ROOT, ".agent-bus-out"), { recursive: true });
        directory = mkdtempSync(join(ROOT, ".agent-bus-out/machine-pack-"));
        const result = JSON.parse(await run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", directory], { cwd: ROOT, timeout: 120_000, env }));
        archive = readFileSync(join(directory, result[0].filename));
      }
      const digest = createHash("sha256").update(archive).digest("hex");
      const state = await remote(`${PREFIX}
if [ "$("$HOME/.local/bin/trantor" --version 2>/dev/null || true)" = ${quote(VERSION)} ] && [ "$(cat trantor.sha256 2>/dev/null || true)" = ${quote(digest)} ]; then echo unchanged; else echo needed; fi\n`);
      if (state === "unchanged") {
        await remote(`${PREFIX}\n${verifyLoginScript(VERSION)}`);
        return [repaired, cleaned].includes("changed") ? "changed" : state;
      }
      await remote('umask 077; cat > "$HOME/.local/share/trantor-machine/trantor.tgz.upload"', { input: archive, timeout: 120_000 });
      return await remote(`${PREFIX}
node -e 'const fs=require("node:fs"),c=require("node:crypto"); if(c.createHash("sha256").update(fs.readFileSync("trantor.tgz.upload")).digest("hex")!==process.argv[1]) process.exit(1)' ${quote(digest)}
mv trantor.tgz.upload trantor.tgz
npm install --global --no-audit --no-fund ./trantor.tgz >&2
${verifyLoginScript(VERSION)}
printf '%s\\n' ${quote(digest)} > trantor.sha256
rm -f trantor.tgz
echo changed\n`);
    } finally { if (directory) rmSync(directory, { recursive: true, force: true }); }
  }
  let report, savedLabel = label;
  const copied = new Set(alreadyThere);
  let enrollments;
  let inspectCopies = !!selection && !selection.includes("projects") && plans.length > 0;
  const eligible = () => plans.filter(row => copied.has(row.project));
  const actions = {
    git: () => remote(gitScript, { raw: true, timeout: 30_000 }),
    node: () => remote(nodeScript, { raw: true }),
    path: () => remote(pathScript), trantor: installTrantor,
    herdr: () => remote(herdrScript),
    claude: () => remote(npmScript("claude", "@anthropic-ai/claude-code")),
    codex: () => remote(npmScript("codex", "@openai/codex")),
    kimi: () => remote(npmScript("kimi", "@moonshot-ai/kimi-code")),
    config: async () => {
      const result = await remote(configScript(eligible()));
      const file = configPath(env), current = readMachinesConfig(file).machines?.[label];
      if (!current || current.join?.id !== machine.join.id) throw new Error("The saved machine route changed during setup.");
      const changed = current.enrollBy !== "caller";
      if (changed) saveJoinedMachine(label, { ...current, enrollBy: "caller" }, file);
      machine.enrollBy = "caller";
      return changed ? "changed" : result;
    },
    projects: async () => {
      await remote(cleanupProjectsScript(plans));
      // alreadyThere (add-projects repeat) goes through enroll and services but is not copied again.
      const todo = plans.filter(row => !alreadyThere.has(row.project));
      const results = [], failed = [];
      for (const [at, row] of todo.entries()) {
        if (todo.length > 1) emit({ id: "projects", state: "running", label: savedLabel, reason: `Copying ${at + 1} of ${todo.length}: ${row.project}` });
        try {
          const result = await setupProject(row, { route: machine.ssh, machine, options, remote, run, env });
          copied.add(row.project);
          projectResult?.({ project: row.project, state: "ok" });
          results.push(result);
        }
        catch (error) {
          const reason = reasonOf(error, "projects");
          projectResult?.({ project: row.project, state: "failed", reason });
          if (todo.length === 1) throw error;
          failed.push(`${row.project} (${reason})`);
        }
      }
      if (failed.length) throw new Error(`${failed.length} of ${todo.length} projects were not copied: ${failed.join("; ")}`);
      return results.includes("changed") ? "changed" : "unchanged";
    },
    enroll: async () => {
      const answers = [];
      enrollments = [];
      const targets = eligible();
      if (step === "enroll" && !targets.length) throw new Error("No project copies are available to enroll on this machine. Check its registered projects before retrying.");
      for (const row of targets) {
        try {
          if (!enroll) throw new Error("Caller enrollment support is required before this machine can send heartbeats.");
          const retry = async (...args) => {
            try { return await run(...args); }
            catch (error) { if (!error.connectionLost) throw error; return run(...args); }
          };
          const answer = await enroll({ project: row.project, hub: row.hub, machine: label, route: machine.ssh, config, env, run: retry });
          if (!answer?.ok) throw new Error(answer?.reason || "The owner did not authorize this account for the project.");
          answers.push(answer);
          enrollments.push({ project: row.project, state: "ok" });
        } catch (error) {
          const result = { project: row.project, state: "failed", reason: reasonOf(error, "enroll") };
          enrollments.push(result);
          projectResult?.(result);
        }
        const result = enrollments.at(-1);
        if (targets.length > 1) emit({ id: "enroll", state: "running", label: savedLabel, project: row.project,
          reason: `${row.project}: ${result.state === "ok" ? "enrolled" : result.reason}`, projects: [...enrollments] });
      }
      const failed = enrollments.filter(row => row.state === "failed");
      if (failed.length) throw new Error(`Could not enroll ${failed.length} of ${enrollments.length} projects: ${failed.map(row => `${row.project} (${row.reason})`).join("; ")}`);
      if (answers.some(answer => answer.changed === true)) return "changed";
      return answers.every(answer => answer.changed === false) ? "unchanged" : "unknown";
    },
    services: async () => {
      const readyProjects = enrollments ? enrollments.filter(row => row.state === "ok").map(row => row.project) : [...copied];
      const result = await remote(supervisorScript(readyProjects));
      // #18948: joining a machine and each update install the hourly disk job. On a machine
      // whose account has no login session the LaunchAgent cannot load; the heartbeat then
      // runs the janitor (machine-heartbeat.mjs), and the machine check says which is true.
      await remote(`${PREFIX}
if [ "$(uname -s)" = Linux ]; then export XDG_RUNTIME_DIR="/run/user/$(id -u)"; fi
"$HOME/.local/bin/trantor" disk install </dev/null || true
`, { timeout: 60_000 });
      await remote(`${PREFIX}
node <<'JS'
const fs = require('node:fs'), path = require('node:path');
const bus = path.join(process.env.HOME, '.agent-bus');
const start = Date.now();
function ready() {
  try {
    const status = JSON.parse(fs.readFileSync(path.join(bus, 'machine-supervisor.json')));
    return Date.now() - status.updatedAt < 15000 && status.children.guardian.pid && (status.children.herdr.pid || status.children.herdr.external) &&
      (${readyProjects.length} === 0 || (status.children.heartbeat.pid && Date.now() - fs.statSync(path.join(bus, 'machine-heartbeat.ok')).mtimeMs < 90000));
  } catch { return false; }
}
const timer = setInterval(() => {
  if (ready()) { clearInterval(timer); console.log('unchanged'); }
  else if (Date.now() - start > 45000) { clearInterval(timer); console.error('The boot supervisor or heartbeat did not become ready. Check the account service logs.'); process.exitCode = 1; }
}, 500);
JS
`, { timeout: 60_000 });
      return result;
    },
    check: async () => {
      report = await check(machine.ssh, undefined, { sshConfig: options[1], projects });
      if (report.machine && report.machine !== label) throw new Error("The machine routing ID changed during setup. Repeat setup before enrolling it.");
      if (report.machine) savedLabel = save(label, machine, report);
      // Without a project there is no hub to talk to yet.
      // The disk step reports the janitor's state but never blocks setup: a machine without a
      // login session cleans through its heartbeat instead of the LaunchAgent (#18948).
      const required = report.steps.filter(row => !["agents", "disk"].includes(row.id) && (projects.length || !["hub", "heartbeat"].includes(row.id)));
      const failure = required.find(row => row.state !== "ok");
      if (failure) { const error = new Error(failure.detail); error.next = failure.next; throw error; }
      const agents = report.steps.find(row => row.id === "agents")?.agents ?? [];
      if (["claude", "codex", "kimi"].some(id => !agents.some(row => row.id === id && row.installed))) throw new Error("One or more agent CLIs are still missing from the login shell.");
      return "unchanged";
    },
  };
  const states = [];
  for (const id of SETUP_STEPS.filter(id => !selection || selection.includes(id))) {
    currentStep = id;
    emit({ id, state: "running", label: savedLabel });
    try {
      let renamed = false;
      if (selection && !["git", "node", "path", "trantor"].includes(id) && !identityResolved) renamed = await adoptIdentity();
      if (inspectCopies && ["config", "enroll", "services"].includes(id)) {
        const present = JSON.parse(await remote(existingCopiesScript(plans)));
        if (!Array.isArray(present) || present.some(project => !projects.includes(project))) throw new Error("The machine did not confirm its project copies.");
        for (const project of present) copied.add(project);
        inspectCopies = false;
      }
      const result = await actions[id]();
      if (id === "trantor" || (step && ["node", "path"].includes(id))) renamed = await adoptIdentity();
      const row = { id, state: "ok", label: savedLabel, next: "No action is needed." };
      if (id === "enroll") row.projects = enrollments;
      if (id === "projects" && skipped.length) row.reason = `Not copied: ${skipped.join(", ")}.`;
      if (result !== "unknown") row.changed = result.trim() !== "unchanged" || renamed;
      if (id === "check") { row.report = report; row.label = savedLabel; }
      states.push(row); emit(row);
    } catch (error) {
      const reason = reasonOf(error, id);
      if (id === "git") error.next = reason.includes("xcode-select --install") ? "xcode-select --install" : /run (.+)\. Then try again/.exec(reason)?.[1];
      const row = { id, state: "failed", label: savedLabel, reason, next: error.next || `Check the ${id} step and repeat machine setup ${savedLabel} --step ${id}.` };
      if (id === "enroll") row.projects = enrollments;
      if (id === "check") { row.report = report; row.label = savedLabel; }
      states.push(row); emit(row);
      if (error.setupIdentityFailed || ["git", "node", "path", "trantor", "config"].includes(id)) break;
    }
  }
  const result = { ok: states.every(row => row.state === "ok"), steps: states, label: savedLabel };
  if (report) result.report = report;
  return result;
}
