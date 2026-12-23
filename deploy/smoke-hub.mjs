// Starts the hub's smoke check with the environment systemd gives the trantor-hub unit.
// Values may be secrets: they go to the child's environment only, never to output or arguments.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// systemd's rules, not a shell's: nothing is expanded and nothing is run.
export function parseUnitEnv(text) {
  const env = {};
  for (const raw of text.replace(/\\\r?\n/g, "").split(/\r?\n/)) {
    const line = raw.trim();
    const at = line.indexOf("=");
    if (at < 1 || /^[#;]/.test(line)) continue;
    const value = line.slice(at + 1).trim();
    const single = /^'([^']*)'$/.exec(value);
    const double = /^"((?:\\.|[^"\\])*)"$/.exec(value);
    env[line.slice(0, at).trim()] = single ? single[1]
      : double ? double[1].replace(/\\(["\\`$])/g, "$1") : value.replace(/\\(.)/g, "$1");
  }
  return env;
}

function unitEnvironment() {
  const shown = spawnSync("systemctl", ["show", "trantor-hub", "-p", "Environment", "-p", "EnvironmentFiles"], { encoding: "utf8" });
  const lines = (shown.status === 0 ? shown.stdout : "").split("\n");
  const env = {};
  for (const line of lines.filter(l => l.startsWith("Environment="))) {
    for (const [, quoted, plain] of line.slice("Environment=".length).matchAll(/"((?:\\.|[^"\\])*)"|(\S+)/g)) {
      const pair = quoted === undefined ? plain : quoted.replace(/\\(.)/g, "$1");
      const at = pair.indexOf("=");
      if (at > 0) env[pair.slice(0, at)] = pair.slice(at + 1);
    }
  }
  for (const line of lines) {
    const [, path, optional] = /^EnvironmentFiles=(.+) \(ignore_errors=(yes|no)\)$/.exec(line) || [];
    if (!path) continue;
    try {
      Object.assign(env, parseUnitEnv(readFileSync(path, "utf8")));
    } catch (error) {
      if (optional === "yes") continue;
      throw new Error(`cannot read the unit's environment file ${path} (${error.code})`);
    }
  }
  return env;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const hub = fileURLToPath(new URL("../hub.mjs", import.meta.url));
    const smoke = spawnSync(process.execPath, [hub, "--smoke"], { env: { ...process.env, ...unitEnvironment() }, stdio: "inherit" });
    process.exit(smoke.status ?? 1);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
