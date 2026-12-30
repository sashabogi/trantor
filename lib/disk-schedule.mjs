import { serviceSpec } from "./service-catalog.mjs";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";

function unitQuote(value) {
  if (/[\r\n\0]/.test(value)) throw new Error("invalid systemd path");
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
}

export function diskSystemdUnits({ scriptPath, nodePath = process.execPath }) {
  const service = readFileSync(new URL("../deploy/trantor-disk.service", import.meta.url), "utf8")
    .replace("@NODE@", unitQuote(nodePath)).replace("@SCRIPT@", unitQuote(scriptPath))
    .replace("@WORKDIR@", dirname(dirname(scriptPath)).replace(/%/g, "%%"));
  return { service, timer: readFileSync(new URL("../deploy/trantor-disk.timer", import.meta.url), "utf8") };
}

export function installDiskTimer({ scriptPath, home = homedir(), system = false, unitDir, exec = spawnSync } = {}) {
  const dir = unitDir || (system ? "/etc/systemd/system" : join(home, ".config", "systemd", "user"));
  const units = diskSystemdUnits({ scriptPath });
  mkdirSync(dir, { recursive: true });
  for (const [extension, body] of Object.entries(units)) writeFileSync(join(dir, serviceSpec("disk").units.find(name => name.endsWith(`.${extension}`))), body);
  const scope = system ? [] : ["--user"];
  for (const args of [[...scope, "daemon-reload"], [...scope, "enable", "--now", serviceSpec("disk").units[0]]]) {
    const result = exec("systemctl", args, { encoding: "utf8" });
    if (result.status !== 0) throw new Error(`systemctl ${args.join(" ")}: ${result.error?.message || result.stderr || "failed"}`);
  }
  return dir;
}

export function diskTimerStatus(exec = spawnSync, { system = false } = {}) {
  const result = exec("systemctl", [...(system ? [] : ["--user"]), "is-active", serviceSpec("disk").units[0]], { encoding: "utf8", timeout: 3000 });
  return result.status === 0 && String(result.stdout).trim() === "active";
}

// #18948: is the scheduled janitor there and running? Joining a machine and each update install
// it (services step). A machine whose account has no login session cannot keep a gui-domain
// LaunchAgent loaded; there the machine heartbeat runs the janitor instead (machine-heartbeat.mjs).
export function diskJobStatus({ platform = process.platform, home = homedir(), uid = process.getuid?.(), exec = spawnSync } = {}) {
  const label = serviceSpec("disk").label;
  if (platform === "darwin") {
    const plist = join(home, "Library", "LaunchAgents", label + ".plist");
    if (!existsSync(plist)) return { installed: false, running: false, detail: "no LaunchAgent plist in ~/Library/LaunchAgents" };
    const probe = exec("launchctl", ["print", `gui/${uid}/${label}`], { encoding: "utf8", timeout: 5000 });
    // An hourly job is loaded, not "running", between its runs — exit 0 is the healthy answer.
    // Requiring state = running would flag every healthy Mac red and double-clean via the heartbeat.
    const running = probe.status === 0;
    return { installed: true, running, detail: running ? "hourly LaunchAgent is loaded" : "LaunchAgent plist is present but not loaded (no login session?)" };
  }
  if (platform === "linux") {
    const system = uid === 0;
    const dir = system ? "/etc/systemd/system" : join(home, ".config", "systemd", "user");
    const installed = serviceSpec("disk").units.every(unit => existsSync(join(dir, unit)));
    if (!installed) return { installed: false, running: false, detail: `no systemd units in ${dir}` };
    const timer = exec("systemctl", [...(system ? [] : ["--user"]), "is-active", serviceSpec("disk").units[0]], { encoding: "utf8", timeout: 5000 });
    return { installed: true, running: timer.status === 0 && String(timer.stdout).trim() === "active", detail: "systemd user timer" };
  }
  return { installed: false, running: false, detail: `no supported scheduler on ${platform}` };
}
