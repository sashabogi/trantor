// #18151: a coding agent opened in a terminal window of its own is outside Trantor, interactive or not.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { drillEnv } from "../drill-env.mjs";
import { directAgentStart } from "../../lib/direct-agent.mjs";
import { terminalWindow } from "../../lib/direct-terminal.mjs";

const files = {
  "/work/go.command": "#!/bin/bash\ncd /some/dir\nclaude \"$(cat kickoff.md)\"\n",
  "/work/quiet.command": "#!/bin/bash\nnpm test\n",
  "/work/start.sh": "codex\n",
  "/work/win.applescript": "tell application \"Terminal\"\n  do script \"claude\"\nend tell\n",
};
const readFile = path => {
  if (!(path in files)) throw new Error("ENOENT");
  return files[path];
};
const check = command => directAgentStart(command, { cwd: "/work", readFile, window: terminalWindow });

const REAL = String.raw`osascript -e 'tell application "Terminal" to do script "cd /some/dir && claude \"$(cat kickoff.md)\""' -e 'tell application "Terminal" to activate'`;

const opens = [
  ["claude", REAL],
  ["claude", `osascript -e "tell application \\"Terminal\\" to do script \\"cd $DIR && claude\\""`],
  ["claude", `osascript -e 'tell application "Terminal" to do script "cd " & quoted form of d & " && claude"'`],
  ["claude", `osascript -e 'set c to "claude --resume 01a2"' -e 'tell application "Terminal" to do script c in window 1'`],
  ["codex", `osascript -e 'tell application "iTerm" to tell current session of current window to write text "codex"'`],
  ["claude", `osascript -e 'tell application "iTerm" to create window with default profile command "claude"'`],
  ["claude", `osascript <<'EOF'\ntell application "Terminal"\n  activate\n  do script "claude"\nend tell\nEOF`],
  ["claude", `osascript -l JavaScript -e 'Application("Terminal").doScript("claude")'`],
  ["claude", "osascript win.applescript"],
  ["claude", `osascript -e 'tell application "Terminal" to activate' -e 'tell application "System Events" to keystroke "claude"'`],
  ["claude", "open go.command"],
  ["claude", "open -a Terminal go.command"],
  ["codex", "open -a iTerm ./start.sh"],
  ["codex", "open -b com.apple.Terminal start.sh"],
  ["claude", "open -na Ghostty --args -e claude"],
  ["claude", "cat > run.command <<'EOF'\nclaude\nEOF\nchmod +x run.command && open run.command"],
  ["claude", "ghostty -e claude"],
  ["codex", "wezterm start -- codex"],
  ["claude", "kitty claude"],
  ["claude", "tmux new-session -d -s helper claude"],
  ["claude", "tmux new -d -s helper 'cd /some/dir && claude'"],
  ["codex", "tmux new-window -n fix codex"],
  ["claude", "tmux split-window -h -c /some/dir claude"],
  ["claude", `tmux new -d -s x && tmux send-keys -t x "cd /some/dir && claude" Enter`],
  ["claude", `tmux new -d -s x \\; send-keys -t x claude C-m`],
  ["claude", "screen -dmS helper claude"],
  ["codex", "screen -S helper -X stuff 'codex\\n'"],
  ["claude", `echo start; osascript -e 'tell application "Terminal" to do script "env -u TRANTOR_ORCH claude"'`],
];

const harmless = [
  `osascript -e 'display notification "claude finished" with title "codex"'`,
  `osascript -e 'tell application "Terminal" to do script "npm test"'`,
  `osascript -e 'tell application "Terminal" to do script "cd /some/dir && trantor open demo"'`,
  `osascript -e 'tell application "Terminal" to do script "claude --version"'`,
  `osascript -e 'tell application "Terminal" to do script "tail -f claude.log"'`,
  `osascript -e 'tell application "Finder" to open folder "claude"'`,
  `osascript -e 'display dialog "do script claude"'`,
  `osascript -e 'tell application "Terminal" to activate'`,
  "osascript missing.scpt",
  "open .",
  "open https://claude.ai",
  "open -a Terminal",
  "open -a Terminal /some/dir",
  "open quiet.command",
  "open -e go.command",
  "open -R go.command",
  `open -a "Visual Studio Code" go.command`,
  "open -a Claude",
  "tmux ls",
  "tmux attach -t claude",
  "tmux new -d -s claude",
  "tmux kill-session -t codex",
  "tmux capture-pane -t claude -p",
  `tmux send-keys -t x "npm test" Enter`,
  `tmux new -d -s t 'npm run dev'`,
  "screen -ls",
  "screen -r claude",
  "screen -dmS claude npm start",
  `grep -r 'do script "claude' .`,
  `git commit -m 'osascript do script claude is refused'`,
  "cat <<'EOF' > doc.md\nopen go.command\ntmux new claude\nEOF",
];

test("a terminal window or tab with a coding agent in it is found", () => {
  for (const [agent, command] of opens) assert.deepEqual(check(command), { agent, via: "window" }, command);
});

test("ordinary osascript, open and tmux commands are not", () => {
  for (const command of harmless) assert.equal(check(command), null, command);
});

test("what runs headless in AppleScript keeps the headless rule", () => {
  assert.equal(check(`osascript -e 'do shell script "codex exec x"'`)?.agent, "codex");
  assert.equal(check(`osascript -e 'do shell script "claude --resume 1"'`), null);
});

const ROOT = resolve(".");
const hook = JSON.parse(readFileSync("hooks/hooks.json", "utf8")).hooks.PreToolUse
  .flatMap(group => group.hooks).find(entry => entry.command.includes("direct-agent.mjs"));
const project = join(process.env.TMPDIR, "demo");
mkdirSync(project, { recursive: true });
writeFileSync(join(project, "go.command"), files["/work/go.command"]);

function run(command, env = {}, cmd = hook.command) {
  const input = JSON.stringify({ session_id: "s", cwd: project, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });
  return spawnSync("sh", ["-c", cmd], { cwd: ROOT, encoding: "utf8", timeout: 30000, input,
    env: drillEnv({ TRANTOR_ORCH: "demo", CLAUDE_PROJECT_DIR: project, CLAUDE_PLUGIN_ROOT: ROOT, ...env }) });
}
const denied = result => (result.stdout ? JSON.parse(result.stdout).hookSpecificOutput?.permissionDecisionReason ?? "" : "");

test("the hook refuses it and names the way to start a project", () => {
  for (const command of [REAL, "open go.command", "tmux new -d claude"]) {
    const reason = denied(run(command));
    assert.match(reason, /^Trantor refused this: .*opens claude in a terminal window of its own/, command);
    assert.match(reason, /`trantor new <name> --start <kickoff file>`/, command);
  }
});

test("a seat is refused the window too, and keeps its headless runs", () => {
  const seat = { TRANTOR_SEAT: "codex", TRANTOR_ORCH: "" };
  assert.match(denied(run(REAL, seat)), /terminal window of its own/);
  assert.match(denied(run("open go.command", seat)), /terminal window of its own/);
  assert.equal(denied(run("codex exec x", seat)), "");
  assert.equal(denied(run("osascript -e 'do shell script \"codex exec x\"'", seat)), "");
});

test("a session that is neither orchestrator nor seat is left alone", () => {
  assert.equal(denied(run(REAL, { TRANTOR_ORCH: "" })), "");
});

test("Kimi's orchestrator is refused the same way", () => {
  const kimi = JSON.parse(readFileSync("kimi.plugin.json", "utf8")).hooks.find(entry => entry.command.includes("direct-agent.mjs"));
  const refused = run("open go.command", {}, kimi.command);
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /opens claude in a terminal window/);
});
