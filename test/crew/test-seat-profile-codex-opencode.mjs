// #14889: codex and opencode seats launch with their own profile, not the operator's skills, global rules
// and extra MCP servers. Runs the real shell over the codex rows and captures the argv the CLI receives.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { codexMcpServers, codexRelayFlags, codexSeatProfileFlags } from "../../bin/crew/codex-relay.mjs";
import { OC_SEAT_CONFIG_DIR, opencodeSeatProfileEnv } from "../../lib/seat-compaction.mjs";

const runner = readFileSync(new URL("../../bin/crew-runner.mjs", import.meta.url), "utf8");

// The operator's config.toml shape: bare and quoted names, nested env tables, a name -c cannot address.
const toml = `model_reasoning_effort = "high"
[mcp_servers.pencil]
command = "/Applications/Pencil.app/mcp"
[mcp_servers.relay]
command = "node"
[mcp_servers.relay.env]
RELAY_AGENT = "codex"
[mcp_servers."figma-dev"]
command = "figma"
[mcp_servers."has.dot"]
command = "x"
[hooks.state]
`;
assert.deepEqual(codexMcpServers(toml), ["pencil", "relay", "figma-dev"]);
assert.deepEqual(codexMcpServers(""), []);

const flags = codexSeatProfileFlags({ env: {}, configToml: toml });
assert.equal(flags, " -c 'skills.include_instructions=false' -c 'features.apps=false'"
  + " -c 'mcp_servers.pencil.enabled=false' -c 'mcp_servers.figma-dev.enabled=false'");
assert.doesNotMatch(flags, /mcp_servers\.relay/, "the relay server stays on: it is the seat's bus");
assert.equal(codexSeatProfileFlags({ env: { TRANTOR_SEAT_PROFILE: "operator" }, configToml: toml }), "");
assert.equal(codexSeatProfileFlags({ env: { CODEX_HOME: "/nonexistent/codex-home" } }),
  " -c 'skills.include_instructions=false' -c 'features.apps=false'", "an unreadable config still drops skills and apps");

assert.match(runner, /replaceAll\("\{R\}", \(\) => codexRelayFlags\(\{ persona: PERSONA, session: SESSION, project: PROJ, hub: HUB \}\) \+ codexSeatProfileFlags\(\)\)/);
const templates = [...runner.matchAll(/`(codex exec[^`]+)`/g)].map(m => m[1]);
assert.equal(templates.length, 3, "codex rows: first, next, nextById");
for (const template of templates) {
  const r = codexRelayFlags({ persona: "codex-8", session: "codex-8:trantor", project: "trantor", hub: "http://127.0.0.1:4477" });
  const command = template.replaceAll("{M}", "").replaceAll("{SID}", "sid-1").replaceAll("{R}", () => r + flags);
  const probe = `codex() { ${process.execPath} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@"; }; ${command.replace('"$(cat {P})"', '"contract"')}`;
  const run = spawnSync("/bin/bash", ["-c", probe], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const settings = [];
  const args = JSON.parse(run.stdout);
  for (let i = 0; i < args.length; i++) if (args[i] === "-c") settings.push(args[++i]);
  for (const want of ["skills.include_instructions=false", "features.apps=false", "mcp_servers.pencil.enabled=false",
    "mcp_servers.figma-dev.enabled=false", 'mcp_servers.relay.env.RELAY_AGENT="codex-8"']) {
    assert.ok(settings.includes(want), `${want} missing from: ${template}`);
  }
  assert.equal(args.at(-1), "contract");
}

// opencode: a seat config dir whose AGENTS.md wins over ~/.claude/CLAUDE.md, and no Claude or external skills.
const ocEnv = opencodeSeatProfileEnv({});
assert.deepEqual(ocEnv, { OPENCODE_CONFIG_DIR: OC_SEAT_CONFIG_DIR, OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1", OPENCODE_DISABLE_EXTERNAL_SKILLS: "1" });
assert.ok(!("OPENCODE_DISABLE_CLAUDE_CODE_PROMPT" in ocEnv), "the project's own CLAUDE.md must still load");
assert.ok(!("OPENCODE_DISABLE_CLAUDE_CODE" in ocEnv), "the umbrella flag also drops the project's CLAUDE.md");
assert.ok(existsSync(join(OC_SEAT_CONFIG_DIR, "AGENTS.md")), "the seat AGENTS.md ships in configs/");
const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
assert.ok(pkg.files.includes("configs/"), "configs/ is in the published package");
assert.deepEqual(opencodeSeatProfileEnv({ TRANTOR_SEAT_PROFILE: "operator" }), {});
assert.match(runner, /if \(cli\.pinned\) Object\.assign\(spawnEnv, opencodeSeatProfileEnv\(\)\);/);

console.log("codex + opencode seat profile: all checks passed");
