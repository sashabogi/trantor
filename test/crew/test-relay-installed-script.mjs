// #15982: a `trantor relay install` run from inside a seat worktree wrote a launcher pinning
// ~/.agent-bus/worktrees/<project>/<seat>/bin/relay.mjs, which goes missing the moment the seat is
// pruned. The launcher must point at the INSTALLED CLI, the doctor must call a worktree pin what it
// is, and its fix line must name the one command that rewrites the launcher.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  installedRelayScript, isSeatWorktreePath, relayLauncher, resolveInstalledTrantorRoot,
} from "../../lib/relay-service.mjs";
import { launcherPathFindings, scriptPinnedPaths } from "../../lib/launch-node.mjs";

test("isSeatWorktreePath flags only paths under the seat worktrees root", () => {
  assert.equal(isSeatWorktreePath("/home/x/.agent-bus/worktrees/trantor/kimi-10/bin/relay.mjs", { HOME: "/home/x" }), true);
  assert.equal(isSeatWorktreePath("/home/x/.agent-bus/worktrees/trantor/kimi-10", { HOME: "/home/x" }), true);
  // the installed CLI is never a worktree
  assert.equal(isSeatWorktreePath("/usr/local/lib/node_modules/trantor/bin/relay.mjs", { HOME: "/home/x" }), false);
  // an AGENT_BUS_DIR override moves the worktrees root with the bus
  assert.equal(isSeatWorktreePath("/srv/bus/worktrees/trantor/kimi-10", { AGENT_BUS_DIR: "/srv/bus", HOME: "/home/x" }), true);
  assert.equal(isSeatWorktreePath("/srv/bus/worktrees/trantor/kimi-10", { HOME: "/home/x" }), false);
});

test("resolveInstalledTrantorRoot resolves the global package and returns \"\" when nothing does", () => {
  const global = mkdtempSync(join(tmpdir(), "trantor-global-"));
  mkdirSync(join(global, "trantor", "bin"), { recursive: true });
  writeFileSync(join(global, "trantor", "bin", "relay.mjs"), "");
  const command = (c) => (c === "npm root -g" ? global : "");
  assert.equal(resolveInstalledTrantorRoot({ command }), join(global, "trantor"));
  assert.equal(resolveInstalledTrantorRoot({ command: () => "" }), "");
  rmSync(global, { recursive: true, force: true });
});

test("installedRelayScript pins the installed CLI when the module root is a worktree", () => {
  const worktree = "/home/x/.agent-bus/worktrees/trantor/kimi-10";
  // hermetic: a real temp install, since the resolver checks bin/relay.mjs exists
  const installed = join(realpathSync(mkdtempSync(join(tmpdir(), "trantor-installed-"))), "trantor");
  mkdirSync(join(installed, "bin"), { recursive: true });
  writeFileSync(join(installed, "bin", "relay.mjs"), "");
  writeFileSync(join(installed, "bin", "cli.mjs"), "");
  // a non-worktree root keeps its own bin/relay.mjs
  assert.equal(installedRelayScript({ HOME: "/home/x" }, installed), join(installed, "bin", "relay.mjs"));
  // a worktree root resolves the installed CLI through the `trantor` on PATH
  const command = (c) => (c === "command -v trantor" ? join(installed, "bin", "cli.mjs") : "");
  assert.equal(installedRelayScript({ HOME: "/home/x" }, worktree, command), join(installed, "bin", "relay.mjs"));
  // when no installed CLI is found the fallback is the worktree root — not a vanished path
  assert.equal(installedRelayScript({ HOME: "/home/x" }, worktree, () => ""), join(worktree, "bin", "relay.mjs"));
});

test("relayLauncher's default resolves the installed CLI when running from a seat", t => {
  const root = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), "launcher-install-")));
  const installed = join(fixture, "installed"), path = join(fixture, "path");
  mkdirSync(join(installed, "bin"), { recursive: true });
  mkdirSync(path);
  writeFileSync(join(installed, "bin", "relay.mjs"), "");
  writeFileSync(join(installed, "bin", "cli.mjs"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  symlinkSync(join(installed, "bin", "cli.mjs"), join(path, "trantor"));
  const saved = { AGENT_BUS_DIR: process.env.AGENT_BUS_DIR, PATH: process.env.PATH };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(fixture, { recursive: true, force: true });
  });
  // Suite HOME is isolated; identify the source seat root explicitly, without
  // borrowing the machine's installed CLI or reading its bus files.
  const at = root.lastIndexOf("/worktrees/");
  process.env.AGENT_BUS_DIR = at < 0 ? join(fixture, "bus") : root.slice(0, at);
  process.env.PATH = path;
  const inSeat = isSeatWorktreePath(root);
  const body = relayLauncher({ bus: "/b", home: "/home/x", cwd: "/repo", project: "trantor", hub: "http://hub.test" });
  const [script] = scriptPinnedPaths(body);
  assert.equal(script, join(inSeat ? installed : root, "bin", "relay.mjs"));
  if (inSeat) assert.notEqual(script, join(root, "bin", "relay.mjs"));
  assert.match(body, /bin\/relay\.mjs' run/);
});

test("launcherPathFindings calls a seat worktree pin out even while it still exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-findings-"));
  const pinned = join(dir, ".agent-bus", "worktrees", "trantor", "kimi-10", "bin", "relay.mjs");
  mkdirSync(pinned.slice(0, pinned.lastIndexOf("/")), { recursive: true });
  writeFileSync(pinned, "");
  const findings = launcherPathFindings([pinned]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, "worktree");
  assert.equal(findings[0].path, pinned);
  // a plain missing path is still "missing", not "worktree"
  const missing = launcherPathFindings(["/nope/bin/relay.mjs"]);
  assert.equal(missing[0].kind, "missing");
  rmSync(dir, { recursive: true, force: true });
});
