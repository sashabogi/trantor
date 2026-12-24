// #18106: what counts as starting a headless coding agent outside Trantor.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { directAgentStart } from "../../lib/direct-agent.mjs";

const RUN2 = `#!/bin/bash
cd /some/dir
codex exec resume 01a2 --skip-git-repo-check -o final.md - < BRIEF2.md > codex-run.log 2>&1
echo done
`;

const files = {
  "/tmp/x/run2.sh": RUN2,
  "/work/run.sh": "claude -p 'do it'\n",
  "/work/sub/run.sh": "kimi --prompt 'do it'\n",
  "/work/sub/noext": "#!/usr/bin/env bash\nopencode run hi\n",
  "/work/tool.py": "#!/usr/bin/env python3\ncodex exec x\n",
  "/work/outer.sh": "bash run.sh\n",
  "/work/quiet.sh": "# codex exec\necho 'codex exec'\ngrep 'claude -p' notes\n",
  "/work/broken.sh": "echo 'never closed\ncodex exec x\n",
  "/work/big.sh": "codex exec x\n" + "#".repeat(256 * 1024),
  "/home/me/go.sh": "dsh --profile headless 'x'\n",
};
const readFile = path => {
  if (!(path in files)) throw new Error("ENOENT");
  return files[path];
};
const check = command => directAgentStart(command, { cwd: "/work", readFile });

const starts = [
  ["codex", "command", "codex exec 'fix the bug'"],
  ["codex", "command", "codex e 'fix the bug'"],
  ["codex", "command", "codex review --base main"],
  ["codex", "command", "codex -m gpt-5 -c model_reasoning_effort=high exec x"],
  ["claude", "command", "claude -p 'fix it'"],
  ["claude", "command", "claude --model sonnet --print < brief.md"],
  ["kimi", "command", "kimi -p hi"],
  ["qwen", "command", "qwen --print hi"],
  ["gemini", "command", "gemini --prompt=hi"],
  ["opencode", "command", "opencode --log-level DEBUG run 'x'"],
  ["dsh", "command", "dsh --profile headless \"run the tests\""],
  ["codex", "command", "FOO=1 BAR=\"a b\" codex exec x"],
  ["codex", "command", "env -u HOME X=1 codex exec x"],
  ["codex", "command", "nohup nice -n 10 codex exec x > log 2>&1 &"],
  ["claude", "command", "timeout -s KILL 600 claude -p x"],
  ["claude", "command", "gtimeout 10m caffeinate -is claude -p x"],
  ["codex", "command", "command exec -a name codex exec x"],
  ["codex", "command", "npx -y @openai/codex@latest exec x"],
  ["claude", "command", "npx --package @anthropic-ai/claude-code claude -p x"],
  ["codex", "command", "/opt/homebrew/bin/codex exec x"],
  ["codex", "command", "cd /some/dir; codex exec x"],
  ["codex", "command", "git pull && codex exec x"],
  ["codex", "command", "false || codex exec x"],
  ["codex", "command", "cat brief.md | codex exec -"],
  ["codex", "command", "sleep 5 & codex exec x"],
  ["codex", "command", "echo go\ncodex exec x"],
  ["codex", "command", "codex \\\n  exec x"],
  ["codex", "command", "out=$(codex exec x)"],
  ["codex", "command", "echo \"result: $(codex exec x)\""],
  ["codex", "command", "echo `codex exec x`"],
  ["codex", "command", "diff <(codex exec x) b"],
  ["codex", "command", "(cd a && codex exec x)"],
  ["codex", "command", "for i in 1 2; do codex exec \"$i\"; done"],
  ["codex", "command", "if true; then codex exec x; fi"],
  ["codex", "command", "bash -c 'codex exec x'"],
  ["claude", "command", "zsh -lc 'cd /a && claude -p x'"],
  ["codex", "command", "cat > n.txt <<EOF\nnotes\nEOF\ncodex exec x"],
  ["codex", "command", "echo $((1<<2))\ncodex exec x"],
  ["codex", "command", "git commit -m 'x' && codex exec y"],
  ["codex", "script", "bash /tmp/x/run2.sh"],
  ["codex", "script", "nohup bash /tmp/x/run2.sh > /tmp/x/run.log 2>&1 &"],
  ["claude", "script", "sh run.sh"],
  ["claude", "script", "source ./run.sh"],
  ["claude", "script", ". ./run.sh"],
  ["claude", "script", "./run.sh"],
  ["claude", "script", "/work/run.sh --flag"],
  ["kimi", "script", "cd sub && zsh -x run.sh"],
  ["kimi", "script", "cd /work/sub; ./run.sh"],
  ["opencode", "script", "sub/noext"],
  ["claude", "script", "bash -c 'bash run.sh'"],
  ["claude", "script", "(cd sub); bash run.sh"],
];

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
  const run = [
    ["codex", "script", "cat > go.sh <<'EOF'\ncodex exec x\nEOF\nbash go.sh"],
    ["codex", "script", "cat <<'EOF' > /tmp/y/go.sh\ncd /a\ncodex exec resume 1\nEOF\nnohup bash /tmp/y/go.sh > log 2>&1 &"],
    ["claude", "script", "tee go.sh <<'EOF'\nclaude -p x\nEOF\nchmod +x go.sh && ./go.sh"],
    ["kimi", "script", "cat <<EOF | tee /tmp/go.sh >/dev/null\nkimi -p x\nEOF\nsh /tmp/go.sh"],
    ["codex", "script", "cat > \"$S/go.sh\" <<'EOF'\ncodex exec x\nEOF\nbash \"$S/go.sh\""],
    ["codex", "script", "cat > go <<-'EOF'\n\t#!/bin/bash\n\tcodex exec x\n\tEOF\nchmod +x go; ./go"],
    ["codex", "script", "cd sub && cat > go.sh <<'EOF'\ncodex exec x\nEOF\nbash /work/sub/go.sh"],
    ["codex", "script", "cat > go.sh <<'A'\ncodex exec x\nA\ncat >> go.sh <<'B'\necho done\nB\nsource go.sh"],
    ["codex", "command", "bash <<'EOF'\ncodex exec x\nEOF"],
    ["codex", "command", "bash -s arg <<EOF\ncodex exec x\nEOF"],
    ["codex", "command", "zsh <<< 'codex exec x'"],
    ["codex", "command", "cat <<'EOF' | bash\ncodex exec x\nEOF"],
  ];
  for (const [agent, via, command] of run) assert.deepEqual(check(command), { agent, via }, command);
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
