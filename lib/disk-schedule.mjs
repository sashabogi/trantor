import { serviceSpec } from "./service-catalog.mjs";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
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
