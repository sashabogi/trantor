#!/usr/bin/env node
import { addMachine, knownMachines, machineSelf, readMachinesConfig, refreshVersions, removeMachine, tailnetDevices } from "../lib/machines.mjs";
import { placementMachines } from "../lib/machine-placement.mjs";
import { heartbeatService, runHeartbeat } from "../lib/machine-heartbeat.mjs";

const [action = "list", ...args] = process.argv.slice(2);
const value = flag => { const at = args.indexOf(flag); return at < 0 ? "" : args[at + 1] || ""; };
try {
  let result;
  if (action === "self") result = machineSelf();
  else if (action === "heartbeat") {
    if (args[0] === "run" && args[1]) {
      runHeartbeat(args[1]);
      result = { project: args[1] };
    } else {
      const project = value("--project");
      if (args.includes("--project") && (!project || project.startsWith("-"))) throw new Error("--project needs a name");
      result = heartbeatService(args[0], { project });
    }
  } else if (action === "add") result = addMachine({ name: value("--name"), ssh: value("--ssh"), device: value("--device") });
  else if (action === "remove") result = removeMachine(args[0]);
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
  } else throw new Error("usage: trantor machine add --name <name> --ssh <destination> | list [--tailnet] | remove <label> | heartbeat install|status|uninstall");
  console.log(JSON.stringify({ ok: true, ...result }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, reason: error.message }));
  process.exitCode = 1;
}
