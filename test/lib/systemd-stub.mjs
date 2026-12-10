import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function installSystemdStub(directory) {
  mkdirSync(directory, { recursive: true });
  const helper = join(directory, "systemd-stub.cjs");
  const script = `
const fs = require("node:fs");
const kind = process.argv[2];
const args = process.argv.slice(3);
const unit = kind === "systemd-run" ? args.find(x => x.startsWith("--unit="))?.slice(7) : args.at(-1);
if (!/^trantor-seat-[a-zA-Z0-9_-]+\\.scope$/.test(unit || "")) process.exit(98);
if (process.env.FAKE_SYSTEMD_LOG) fs.appendFileSync(process.env.FAKE_SYSTEMD_LOG, JSON.stringify({ kind, args }) + "\\n");
if (kind === "systemctl") {
  if (args.includes("show")) console.log("Result=" + (process.env.FAKE_SYSTEMD_OOM === "1" ? "oom-kill" : "success") + "\\nMemoryPeak=8589934592");
  process.exit(0);
}
if (process.env.FAKE_SYSTEMD_REFUSE === "1") process.exit(1);
const at = args.indexOf("--");
if (at < 0) process.exit(97);
`;
  writeFileSync(helper, script);
  const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  // Scope mode execs its command; an extra parent would break the runner's process-group signals.
  writeFileSync(join(directory, "systemd-run"), `#!/bin/sh
${quote(process.execPath)} ${quote(helper)} systemd-run "$@" || exit $?
while [ "$1" != "--" ]; do shift; done
shift
exec "$@"
`, { mode: 0o755 });
  writeFileSync(join(directory, "systemctl"), `#!/bin/sh
exec ${quote(process.execPath)} ${quote(helper)} systemctl "$@"
`, { mode: 0o755 });
  return directory;
}
