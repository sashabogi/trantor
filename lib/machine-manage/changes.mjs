// #18435: machine add-projects and machine update — thin flows over the one existing setup.
import { readMachinesConfig, configPath, resolveMachine } from "../machines.mjs";
import { checkProjects } from "../machine-check.mjs";
import { checkoutFor } from "../project.mjs";
import { setupMachine } from "../machine-setup/setup.mjs";
import { runCommand } from "../machine-setup/transport.mjs";
import { machineProjectPresence } from "./projects.mjs";

const ADD_STEPS = ["git", "projects", "config", "enroll", "services", "check"];
const COPYING = /^Copying \d+ of \d+: (.+)$/;
const HAND_ADDED = "This machine was added by hand. Add it again with Add a machine to manage it here.";

// Copies only the projects the machine does not already have; a repeat skips everything.
// Streams one {id:"projects", project, state, at, of, reason?} row per requested project, then the
// setup rows of the later steps, and returns the last row {ok, label, steps, failed:[project]}.
export async function addProjects(label, { projects = [] } = {}, deps = {}) {
  const env = deps.env ?? process.env;
  const config = deps.config ?? readMachinesConfig(configPath(env));
  const emit = deps.emit ?? (() => {});
  const run = deps.run ?? runCommand;
  label = resolveMachine(label, config);
  const entry = config.machines?.[label];
  if (!entry) throw new Error("Machine not found.");
  if (!entry.join?.id) {
    const result = { ok: false, label, reason: HAND_ADDED, steps: [], failed: [] };
    emit(result);
    return result;
  }
  projects = checkProjects(projects);
  if (!projects.length) throw new Error("Name at least one project with --project.");
  const presence = await machineProjectPresence(label, { env, config, run });
  if (presence === null) {
    const reason = "Update Trantor on that machine first, then add projects.";
    const result = { ok: false, label, reason, steps: [], failed: [] };
    emit(result);
    return result;
  }
  const of = projects.length;
  const position = project => projects.indexOf(project) + 1;
  const copy = [], kept = [];
  for (const project of projects) {
    let reason = "";
    if (presence.get(project)) { reason = "already on the machine"; kept.push(project); }
    else {
      const directory = (deps.checkout ?? (name => checkoutFor(name, env)))(project);
      if (!directory) reason = "has no folder on this computer";
      else {
        try { await run("git", ["-C", directory, "rev-parse", "--verify", "HEAD"], { timeout: 30_000, env }); }
        catch { reason = "has no commit yet"; }
      }
      if (!reason) { copy.push(project); continue; }
    }
    emit({ id: "projects", project, state: "skipped", at: position(project), of, reason });
  }
  const outcomes = new Map();
  const setup = await setupMachine(label, { projects: [...copy, ...kept], steps: ADD_STEPS }, {
    ...deps, env, config,
    alreadyThere: new Set(kept),
    projectResult: row => outcomes.set(row.project, row),
    emit: row => {
      const moving = row.id === "projects" && row.state === "running" ? COPYING.exec(row.reason ?? "") : null;
      if (moving) { emit({ id: "projects", project: moving[1], state: "running", at: position(moving[1]), of }); return; }
      if (row.id === "projects") {
        // Setup counts only when it copies several; one project still has to show that it moves.
        if (row.state === "running" && copy.length === 1) emit({ id: "projects", project: copy[0], state: "running", at: position(copy[0]), of });
        if (["ok", "failed"].includes(row.state)) {
          for (const project of copy) {
            const outcome = outcomes.get(project);
            const terminal = { id: "projects", project, state: outcome?.state ?? "ok", at: position(project), of };
            if (outcome?.state === "failed") terminal.reason = outcome.reason;
            emit(terminal);
          }
        }
        return;
      }
      emit(row);
    },
  });
  const failed = projects.filter(project => outcomes.get(project)?.state === "failed");
  const result = { ok: setup.ok, label: setup.label, steps: setup.steps, failed };
  emit(result);
  return result;
}

// Brings the remote CLI to this version, rewrites the boot services and re-checks.
export async function updateMachine(label, deps = {}) {
  const config = deps.config ?? readMachinesConfig();
  label = resolveMachine(label, config);
  const entry = config.machines?.[label];
  if (!entry) throw new Error("Machine not found.");
  if (!entry.join?.id) return { ok: false, label, reason: HAND_ADDED, steps: [] };
  const result = await setupMachine(label, { steps: ["trantor", "services", "check"] }, { ...deps, config });
  return { ok: result.ok, label: result.label, steps: result.steps };
}
