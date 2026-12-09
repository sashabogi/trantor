// #14889: a Claude seat launches with its own profile, not the operator's ~/.claude config.
// Runs the real shell over every claude template and captures the argv the CLI would receive.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { claudeSeatProfileFlags, ancestorMemoryFiles } from "../../bin/crew/claude-profile.mjs";

const runner = readFileSync(new URL("../../bin/crew-runner.mjs", import.meta.url), "utf8");
const templates = [...runner.matchAll(/(?:first|firstById|next|nextById|stateNext):\s+`(claude[^`]+)`/g)].map(m => m[1]);
assert.equal(templates.length, 5, "every claude row: first, firstById, next, nextById, stateNext");
for (const t of templates) assert.match(t, /\{M\}\{C\}/, `profile placeholder missing in: ${t}`);
assert.match(runner, /replaceAll\("\{C\}", \(\) => claudeSeatProfileFlags\(\{ root: join\(import\.meta\.dirname, "\.\."\), dir: TURN_DIR \}\)\)/);

const root = join(import.meta.dirname, "..", "..");
assert.ok(existsSync(join(root, ".claude-plugin", "plugin.json")), "the runner's package root is a loadable plugin");
assert.ok(existsSync(join(root, "mcp.mjs")), "the relay MCP entry ships beside the runner");

const odd = "/tmp/it's a root";
const seatDir = "/Users/op/.agent-bus/worktrees/trantor/claude-4";
let checks = 0;
for (const r of [root, odd]) {
  for (const template of templates) {
    const command = template.replaceAll("{M}", " --model sonnet").replaceAll("{C}", () => claudeSeatProfileFlags({ root: r, dir: seatDir, env: {} }))
      .replaceAll("{SID}", "sid-1").replaceAll("{S}", "/dev/null").replace('"$(cat {P})"', '"contract"');
    const probe = `claude() { ${process.execPath} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@"; }; ${command}`;
    const run = spawnSync("/bin/bash", ["-c", probe], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const args = JSON.parse(run.stdout);
    const val = flag => args[args.indexOf(flag) + 1];
    assert.equal(val("--setting-sources"), "project", "user settings, plugins and CLAUDE.md stay out");
    assert.equal(val("--plugin-dir"), r, "the trantor plugin (hooks) comes from the runner's package");
    assert.ok(args.includes("--strict-mcp-config"), "no operator or account MCP servers");
    assert.ok(args.includes("--disable-slash-commands"), "no skills listing");
    const mcp = JSON.parse(val("--mcp-config"));
    assert.deepEqual(Object.keys(mcp.mcpServers), ["plugin_trantor_relay"], "tool names stay mcp__plugin_trantor_relay__*");
    assert.deepEqual(mcp.mcpServers.plugin_trantor_relay, { command: "node", args: [join(r, "mcp.mjs")] });
    const settings = JSON.parse(val("--settings"));
    assert.equal(settings.autoMemoryEnabled, false, "the main checkout's MEMORY.md stays out");
    assert.ok(settings.claudeMdExcludes.includes("/Users/op/.claude/CLAUDE.md"), "the operator's global CLAUDE.md, loaded as an ancestor's project memory under $HOME, is excluded");
    assert.ok(!settings.claudeMdExcludes.some(f => f.startsWith(seatDir + "/")), "the seat's own project CLAUDE.md still loads");
    assert.ok(args.includes("--dangerously-skip-permissions"));
    assert.ok(args.includes("contract"));
    checks++;
  }
}
const anc = ancestorMemoryFiles("/a/b/c");
assert.deepEqual(anc, ["/a/b/CLAUDE.md", "/a/b/CLAUDE.local.md", "/a/b/.claude/CLAUDE.md", "/a/CLAUDE.md", "/a/CLAUDE.local.md", "/a/.claude/CLAUDE.md", "/CLAUDE.md", "/CLAUDE.local.md", "/.claude/CLAUDE.md"]);
assert.deepEqual(ancestorMemoryFiles(undefined), []);
assert.equal(claudeSeatProfileFlags({ root, env: { TRANTOR_SEAT_PROFILE: "operator" } }), "", "escape hatch keeps today's argv");
console.log(`claude seat profile: ${checks} template/root cases passed, escape hatch ok`);
