// #18106: what counts as starting a headless coding agent outside Trantor.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { directAgentStart } from "../../lib/direct-agent.mjs";
import { files, RUN2, starts, written } from "./direct-agent-cases.mjs";

const readFile = path => {
  if (!(path in files)) throw new Error("ENOENT");
  return files[path];
};
const check = command => directAgentStart(command, { cwd: "/work", readFile });

const harmless = [
  "",
  "git status",
  "echo codex exec x",
  "echo 'codex exec'; echo \"claude -p hi\"",
  "echo '$(codex exec x)'",
  "printf '%s' codex exec",
  "git commit -m 'codex exec is refused now'",
  "git commit -m \"$(cat <<'EOF'\nRefuse codex exec\n\nclaude -p too (it's a \"test\")\nEOF\n)\"",
  "cat <<'EOF' > rules.md\ncodex exec x\nEOF",
  "cat <<-END\n\tcodex exec x\n\tEND\nls",
  "ls # codex exec x",
  "grep -rn 'codex exec' lib",
  "rg claude -p",
  "pgrep -fl codex exec",
  "ps aux | grep 'codex exec'",
  "which codex claude",
  "ls codex exec",
  "cat run.sh",
  "codex --help",
  "codex exec --help",
  "codex --version",
  "codex login",
  "codex logout",
  "codex mcp list",
  "codex resume",
  "codex 'exec'ute",
  "claude -p --help",
  "claude --version",
  "claude mcp add x -- claude -p",
  "claude",
  "kimi login",
  "gemini -v",
  "opencode auth login",
  "dsh --version",
  "dsh plugin --profile x add pkg",
  "command -v codex",
  "trantor seat add codex exec",
  "scrooge codex exec x",
  "/usr/local/bin/trantor send x 'codex exec'",
  "codex exec 'unterminated",
  "echo $(codex exec x",
  "bash missing.sh",
  "bash outer.sh",
  "bash quiet.sh",
  "bash broken.sh",
  "bash big.sh",
  "./tool.py",
  "cd \"$SOMEWHERE\" && bash run.sh",
  "bash \"$DIR/run.sh\"",
  "bash -n run.sh",
  "constructor __proto__ -p",
];

test("a command that starts a headless agent is named", () => {
  assert.ok(starts.length >= 20);
  for (const [agent, via, command] of starts) assert.deepEqual(check(command), { agent, via }, command);
});

test("reading, searching, quoting, help, login and unparseable input are never refused", () => {
  assert.ok(harmless.length >= 25);
  for (const command of harmless) assert.equal(check(command), null, command);
});

// The file doesn't exist yet when the guard looks: its body is in the command.
test("a script written by a heredoc and run in the same command is read from the command", () => {
  for (const [agent, via, command] of written) assert.deepEqual(check(command), { agent, via }, command);
  for (const command of [
    "cat > go.sh <<'EOF'\ncodex exec x\nEOF",
    "cat > go.sh <<'EOF'\necho codex exec\nEOF\nbash go.sh",
    "python3 <<'EOF'\ncodex exec x\nEOF",
    "cat > notes.md <<'EOF'\ncodex exec x\nEOF\nbash quiet.sh",
    "bash quiet.sh <<'EOF'\ncodex exec x\nEOF",
    "cat <<'EOF' | grep bash\ncodex exec x\nEOF",
    "cat <<'EOF' || bash\ncodex exec x\nEOF",
  ]) assert.equal(check(command), null, command);
});

test("a script under HOME is read through ~ and $HOME", t => {
  const home = process.env.HOME;
  process.env.HOME = "/home/me";
  t.after(() => { process.env.HOME = home; });
  for (const command of ["bash ~/go.sh", "bash \"$HOME/go.sh\"", "cd && sh ${HOME}/go.sh"]) {
    assert.deepEqual(check(command), { agent: "dsh", via: "script" }, command);
  }
});

test("without readFile the real script is read from disk, up to 256 KB", () => {
  const cwd = join(process.env.TMPDIR, "direct agent");
  mkdirSync(join(cwd, "folder.sh"), { recursive: true });
  writeFileSync(join(cwd, "run2.sh"), RUN2);
  writeFileSync(join(cwd, "big.sh"), files["/work/big.sh"]);
  assert.deepEqual(directAgentStart("bash run2.sh", { cwd }), { agent: "codex", via: "script" });
  for (const command of ["bash big.sh", "bash none.sh", "bash folder.sh", "bash /dev/null"]) {
    assert.equal(directAgentStart(command, { cwd }), null, command);
  }
  assert.equal(directAgentStart(undefined), null);
});
