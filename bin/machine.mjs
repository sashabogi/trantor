#!/usr/bin/env node
import { addMachine, knownMachines, machineSelf, readMachinesConfig, refreshVersions, removeMachine, renameMachine, tailnetDevices } from "../lib/machines.mjs";
import { checkMachine, machineCheckData, checkProjects } from "../lib/machine-check.mjs";
import { placementMachines } from "../lib/machine-placement.mjs";
import { heartbeatService, runHeartbeat } from "../lib/machine-heartbeat.mjs";
import { setupMachine } from "../lib/machine-setup/setup.mjs";
import { previewJoinScript } from "../lib/machine-join/script.mjs";
import { inviteMachine } from "../lib/machine-join/invite.mjs";
import { machineTest } from "../lib/machine-test/run.mjs";
import { createMachineTestIo } from "../lib/machine-test/real.mjs";
import { showMachine } from "../lib/machine-manage/show.mjs";
import { localProjectRows, machineProjectPresence } from "../lib/machine-manage/projects.mjs";
import { addProjects, updateMachine } from "../lib/machine-manage/changes.mjs";

const [action = "list", ...args] = process.argv.slice(2);
const value = flag => { const at = args.indexOf(flag); return at < 0 ? "" : args[at + 1] || ""; };
try {
  let result;
  const projects = () => checkProjects(args.flatMap((arg, i) => arg === "--project" ? [args[i + 1]] : []));
  if (action === "script") {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--json") continue;
      if (args[i] !== "--account") throw new Error(`Unknown script option: ${args[i]}`);
      if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error("--account needs a value.");
      i++;
    }
    result = { script: previewJoinScript({ account: args.includes("--account") ? value("--account") : undefined }) };
  }
  else if (action === "invite") {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
    try {
      const emit = row => {
        if (args.includes("--json")) console.log(JSON.stringify(row));
        else if (row.state === "waiting") console.log(`Paste this on the invited computer within 15 minutes:\n${row.command}`);
        else {
          console.log(`${row.state}${row.reason ? `: ${row.reason}` : ""}`);
          for (const step of row.report?.steps ?? []) console.log(`${step.id}: ${step.state}: ${step.detail} ${step.next}`);
        }
      };
      result = await inviteMachine({ device: value("--device"), name: value("--name"), account: args.includes("--account") ? value("--account") : undefined }, { signal: controller.signal, emit });
      if (result.state !== "checked") process.exitCode = 1;
    } finally { process.off("SIGINT", cancel); process.off("SIGTERM", cancel); }
  }
  else if (action === "setup") {
    for (let i = 1; i < args.length; i++) {
      if (args[i] === "--json") continue;
      if (!["--project", "--step"].includes(args[i])) throw new Error(`Unknown setup option: ${args[i]}`);
      if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error(`${args[i]} needs a value.`);
      i++;
    }
    result = await setupMachine(args[0], { projects: projects(), step: value("--step") }, {
      emit: row => console.log(args.includes("--json") ? JSON.stringify(row) : `${row.id}: ${row.state}${row.reason ? `: ${row.reason}` : ""}${row.next && row.state === "failed" ? ` ${row.next}` : ""}`),
    });
    if (args.includes("--json")) console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  }
  else if (action === "self") {
    result = machineSelf();
    if (args.includes("--check-data")) result.check = machineCheckData(projects());
  }
  else if (action === "check") {
    result = checkMachine(value("--ssh"), undefined, { projects: projects() });
    if (!args.includes("--json")) {
      for (const step of result.steps) console.log(`${step.id}: ${step.state} — ${step.detail} ${step.next}`);
    }
  }
  else if (action === "heartbeat") {
    if (args[0] === "run" && args[1]) {
      const { keeperHere } = await import("../lib/rent/here.mjs");
      runHeartbeat(args[1], { keeper: keeperHere(args[1]) });
      result = { project: args[1] };
    } else {
      const project = value("--project");
      if (args.includes("--project") && (!project || project.startsWith("-"))) throw new Error("--project needs a name");
      result = heartbeatService(args[0], { project });
    }
  } else if (action === "test") {
    // #18303: one fresh seat, one tiny contract, the commit read back over the saved route, then down.
    const VALUE_FLAGS = new Set(["--project", "--agent"]);
    let label = "";
    for (let i = 0; i < args.length; i += 1) {
      if (VALUE_FLAGS.has(args[i])) { i += 1; continue; }
      if (!args[i].startsWith("-")) { label = args[i]; break; }
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const onPipeError = error => { if (error?.code === "EPIPE") cancel(); };
    process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
    process.stdout.on("error", onPipeError);
    try {
      const io = createMachineTestIo({
        signal: controller.signal,
        emit: line => { try { console.log(JSON.stringify(line)); } catch { controller.abort(); } },
      });
      result = await machineTest({ label, project: value("--project"), agent: value("--agent") }, io);
      process.exitCode = result.ok ? 0 : 1;
    } finally { process.off("SIGINT", cancel); process.off("SIGTERM", cancel); process.stdout.off("error", onPipeError); }
  } else if (action === "add") result = addMachine({ name: value("--name"), ssh: value("--ssh"), device: value("--device") });
  else if (action === "remove") result = removeMachine(args[0]);
  else if (action === "show") result = showMachine(args[0] ?? "");
  else if (action === "projects") {
    const forLabel = value("--for");
    if (args.includes("--for") && !forLabel) throw new Error("--for needs a saved machine label.");
    const rows = await localProjectRows({});
    if (forLabel) {
      const presence = await machineProjectPresence(forLabel, {});
      for (const row of rows) row.there = presence === null ? null : !!presence.get(row.project);
    }
    result = { projects: rows };
  }
  else if (action === "add-projects") {
    const emit = row => console.log(args.includes("--json") ? JSON.stringify(row) : row.steps ? `${row.ok ? "ok" : "failed"}: ${row.reason ?? (row.failed.length ? row.failed.join(", ") : row.label)}` : `${row.id}: ${row.state}${row.project ? ` ${row.project}` : ""}${row.reason ? ` — ${row.reason}` : ""}`);
    result = await addProjects(args[0] ?? "", { projects: projects() }, { emit });
    if (!result.ok) process.exitCode = 1;
  }
  else if (action === "rename") result = renameMachine(args[0] ?? "", value("--name"));
  else if (action === "update") {
    const emit = row => console.log(args.includes("--json") ? JSON.stringify(row) : `${row.id}: ${row.state}${row.reason ? `: ${row.reason}` : ""}`);
    result = await updateMachine(args[0] ?? "", { emit });
    if (args.includes("--json")) console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  }
  else if (action === "list") {
    if (args.includes("--tailnet")) result = { devices: tailnetDevices() };
    else {
      const config = readMachinesConfig();
      let machines = knownMachines(config);
      const project = value("--project");
      if (args.includes("--placement")) {
        if (!project) throw new Error("Placement requires --project.");
        machines = await placementMachines(project, { config });
      }
      machines = refreshVersions(machines);
      result = { machines, local: machineSelf(config).machine };
    }
  } else throw new Error("usage: trantor machine setup <label> [--project <name>] [--step <id>] [--json] | script [--account <name>] [--json] | invite --device <id> --name <name> [--account <existing-user>] [--json] | check --ssh <destination> [--project <name>] [--json] | test <label> --project <name> --agent claude|codex|kimi [--json] | add --name <name> --ssh <destination> | show <label> [--json] | projects [--for <label>] [--json] | add-projects <label> --project <name>... [--json] | rename <label> --name <name> [--json] | update <label> [--json] | list [--tailnet] | remove <label> | heartbeat install|status|uninstall");
  if (!["invite", "setup", "test", "add-projects", "update"].includes(action) && (action !== "check" || args.includes("--json"))) console.log(JSON.stringify({ ok: true, ...result }));
} catch (error) {
  const failure = { ok: false, reason: error.message };
  if (["invite", "setup"].includes(action)) failure.state = "failed";
  console.log(JSON.stringify(failure));
  process.exitCode = 1;
}
