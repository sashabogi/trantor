#!/usr/bin/env node
import { CrewRelay } from "../lib/relay-crew.mjs";
import { installRelay, relayStatus, relayStatusText, uninstallRelay, writeRelayStatus } from "../lib/relay-service.mjs";
import { machineLabel } from "../lib/machine-label.mjs";
import { busDir, hostId, readConfig, resolveHubInfo, resolveProject } from "../lib/project.mjs";

const config = readConfig();
const project = resolveProject();
const hub = resolveHubInfo(project).url;
const command = process.argv[2] || "run";
try {
  if (command === "status") {
    const status = await relayStatus({ config, project, hub });
    console.log(process.argv.includes("--json") ? JSON.stringify(status, null, 2) : relayStatusText(status));
  } else if (command === "install") {
    const installed = installRelay({ config, project, hub });
    console.log(`${installed.system ? "systemd" : installed.platform === "linux" ? "systemd user" : "launchd"} relay installed at ${installed.unit}`);
  } else if (command === "uninstall") {
    const removed = uninstallRelay();
    console.log(`relay keepalive removed from ${removed.unit}`);
  } else if (command === "run") {
    if (config.relay?.crew !== true) {
      console.error('trantor relay: disabled. Set "relay.crew": true in ~/.agent-bus/config.json, then run this command again.');
      process.exit(1);
    }
    const relay = new CrewRelay({ project, hub, machine: machineLabel(config) || hostId() });
    process.once("SIGINT", () => { void relay.stop(); });
    process.once("SIGTERM", () => { void relay.stop(); });
    try { await relay.run(); }
    catch (error) {
      writeRelayStatus(busDir(), { session: relay.session || "", lastError: error.message });
      throw error;
    }
  } else {
    console.error("usage: trantor relay [run|install|status|uninstall]");
    process.exit(1);
  }
} catch (error) {
  console.error(`trantor relay: ${error.message}`);
  process.exitCode = 1;
}
