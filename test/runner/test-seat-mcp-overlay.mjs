#!/usr/bin/env node
// #11854 drill - opencode seats load only the relay MCP server: the overlay builder, the config
// reader (fail open), and the merged OPENCODE_CONFIG_CONTENT the runner sets.
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ocCompactionContent, readOpencodeUserConfig, SEAT_SYSTEM_READ_RULES, seatMcpOverlay, seatPermissionOverlay, seatConfigContent } from "../../lib/seat-compaction.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? "" : `\n          ${extra}`}`); cond ? pass++ : fail++; };

const user = { mcp: { pencil: { type: "local", enabled: true }, relay: { type: "local", enabled: true }, graft: { type: "local", enabled: true } }, theme: "x" };

const o = seatMcpOverlay(user, {});
ok("pencil and graft are disabled", o?.mcp?.pencil?.enabled === false && o?.mcp?.graft?.enabled === false, JSON.stringify(o));
ok("relay is left alone", !("relay" in o.mcp));
ok("nothing but mcp in the overlay", Object.keys(o).join() === "mcp");

ok("no config -> no overlay", seatMcpOverlay(null, {}) === null && seatMcpOverlay(undefined, {}) === null);
ok("no mcp block -> no overlay", seatMcpOverlay({ theme: "x" }, {}) === null);
ok("garbage mcp block -> no overlay", seatMcpOverlay({ mcp: "nope" }, {}) === null && seatMcpOverlay({ mcp: [1] }, {}) === null);
ok("only relay -> no overlay", seatMcpOverlay({ mcp: { relay: {} } }, {}) === null);
ok("TRANTOR_SEAT_MCP=all keeps every server", seatMcpOverlay(user, { TRANTOR_SEAT_MCP: "all" }) === null);

mkdirSync(join(process.cwd(), ".agent-bus-out"), { recursive: true });
const dir = mkdtempSync(join(process.cwd(), ".agent-bus-out", "seat-mcp-"));
const home = join(dir, "home"); mkdirSync(join(home, ".config", "opencode"), { recursive: true });
ok("missing config file -> null", readOpencodeUserConfig({}, home) === null);
writeFileSync(join(home, ".config", "opencode", "opencode.json"), "{ not json");
ok("garbage config file -> null", readOpencodeUserConfig({}, home) === null);
writeFileSync(join(home, ".config", "opencode", "opencode.json"), JSON.stringify(user));
ok("default path is read", readOpencodeUserConfig({}, home)?.theme === "x");
const alt = join(dir, "alt.json"); writeFileSync(alt, JSON.stringify({ mcp: { only: {} } }));
ok("$OPENCODE_CONFIG wins", Object.keys(readOpencodeUserConfig({ OPENCODE_CONFIG: alt }, home).mcp).join() === "only");
const jc = join(home, ".config", "opencode"); writeFileSync(join(jc, "opencode.json"), "x"); writeFileSync(join(jc, "opencode.jsonc"), `{\n  // note\n  "mcp": { "a": {} }\n}`);
ok("opencode.jsonc with // comment lines is read", Object.keys(readOpencodeUserConfig({}, home)?.mcp || {}).join() === "a");

// TRANSPORT: the exact string the runner puts in OPENCODE_CONFIG_CONTENT
const both = JSON.parse(seatConfigContent(ocCompactionContent({}, 1_000_000), seatMcpOverlay(user, {})));
ok("merged content has compaction and mcp", !!both.compaction?.auto && both.mcp?.pencil?.enabled === false && both.mcp?.graft?.enabled === false, JSON.stringify(both));
ok("compaction block survives the merge", both.compaction.reserved === 900_000);
const mcpOnly = JSON.parse(seatConfigContent(ocCompactionContent({ TRANTOR_OC_COMPACTION: "off" }), seatMcpOverlay(user, {})));
ok("compaction off + servers -> mcp overlay alone", !mcpOnly.compaction && mcpOnly.mcp?.pencil?.enabled === false);
ok("compaction off + nothing to disable -> empty", seatConfigContent(ocCompactionContent({ TRANTOR_OC_COMPACTION: "off" }), null) === "");
ok("compaction only, no overlay -> unchanged", seatConfigContent('{"compaction":{"auto":true}}', null) === '{"compaction":{"auto":true}}');

// #14048: the heavy-gate shim folder sits on the seat's PATH outside its worktree; reading it must not end the turn.
const SHIM = "/usr/local/lib/node_modules/trantor/bin/heavy-gate-shim";
const rule = `${SHIM}/**`;
const overlay = (shim, config = null, env = {}) => seatPermissionOverlay(shim, config, env, "/seat-home", "/seat-temp");
const p0 = overlay(SHIM);
ok("no user config -> the shim folder is allowed", p0?.permission?.external_directory?.[rule] === "allow", JSON.stringify(p0));
ok("default outside access is denied", p0.permission.external_directory["*"] === "deny" && Object.keys(p0.permission).join() === "external_directory");
const p00 = overlay("", null);
ok("no shim folder -> the /proc read rules still apply (#15490)", SEAT_SYSTEM_READ_RULES.every((r) => p00.permission.external_directory[r] === "allow"), JSON.stringify(p00));
const p1 = overlay(SHIM, { permission: { bash: { "rm *": "deny" }, external_directory: { "~/ref/**": "allow" } } });
ok("the user's other permission rules are carried", p1.permission.bash?.["rm *"] === "deny" && p1.permission.external_directory["~/ref/**"] === "allow" && p1.permission.external_directory[rule] === "allow", JSON.stringify(p1));
const p2 = overlay(SHIM, { permission: { external_directory: "deny" } });
ok("a blanket deny stays the broad rule and our rules come last", JSON.stringify(p2) === JSON.stringify(p0), JSON.stringify(p2));
const p3 = overlay(SHIM, { permission: { external_directory: { "/proc/?": "deny", "~/ref/**": "allow" } } });
ok("a user rule on the same key is moved after theirs, ours last", JSON.stringify(Object.keys(p3.permission.external_directory).slice(-2)) === JSON.stringify(SEAT_SYSTEM_READ_RULES) && p3.permission.external_directory["/proc/?"] === "allow", JSON.stringify(p3));

// #15490: opencode asks external_directory with "<parent>/*" and matches rules with * -> .*, ? -> one char
// (Wildcard.match in opencode 1.16). Replay that matcher with its findLast so the rules are checked as opencode reads them.
const ocMatch = (req, pat) => new RegExp("^" + pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "s").test(req);
const ocAction = (rules, file) => {
  const req = `${file.slice(0, file.lastIndexOf("/"))}/*`;
  return Object.entries(rules).findLast(([pat]) => ocMatch(req, pat))?.[1] ?? "ask";
};
const pr = overlay("", { permission: { external_directory: "deny" } }).permission.external_directory;
for (const f of ["/proc/loadavg", "/proc/meminfo", "/proc/cpuinfo", "/proc/uptime", "/proc/stat", "/proc/pressure/cpu", "/proc/pressure/memory"]) ok(`${f} is allowed`, ocAction(pr, f) === "allow");
for (const f of ["/proc/sys/kernel/sysrq", "/proc/1/environ", "/proc/self/mem", "/proc/sys/vm/drop_caches", "/etc/shadow", "/root/.ssh/id_rsa"]) ok(`${f} is not opened`, ocAction(pr, f) === "deny");
ok("no rule reaches into /proc subfolders", !Object.keys(pr).some((k) => k.startsWith("/proc") && (k.includes("*") || k.includes("sys"))));
// #15737 measured with the real Mac opencode 1.16.2 and a deterministic local provider:
// ask: one model request, auto-reject, turn ends; deny: tool error, second model request.
// The built overlay also completed an allowed read and recovered from a denied read.
for (const action of ["allow", "ask", "deny"]) {
  const rules = overlay(SHIM, { permission: { external_directory: action } }).permission.external_directory;
  ok(`blanket ${action} becomes a recoverable deny outside safe paths`, ocAction(rules, "/etc/hosts") === "deny");
}
const wildcardAllow = overlay("", { permission: { external_directory: { "*": "allow" } } }).permission.external_directory;
ok("object wildcard allow also becomes deny", ocAction(wildcardAllow, "/etc/hosts") === "deny");
const safeAsk = overlay("", { permission: { external_directory: { "/tmp/**": "ask" } } }).permission.external_directory;
ok("safe allowances override user prompts", ocAction(safeAsk, "/tmp/scratch/file") === "allow");
const asks = overlay("", { permission: { external_directory: { "*": "ask", "/reference/**": "ask", "/allowed/**": "allow" } } }).permission.external_directory;
ok("specific asks are denied, explicit user allows survive", ocAction(asks, "/reference/readme") === "deny" && ocAction(asks, "/allowed/readme") === "allow" && ocAction(asks, "/etc/hosts") === "deny");
for (const f of ["/seat-temp/scratch.txt", "/tmp/smoke-real-bus/scratch.txt", "/seat-home/.local/share/opencode/log/turn.log"]) {
  ok(`${f} is allowed without prompting`, ocAction(p0.permission.external_directory, f) === "allow");
}
for (const f of ["/seat-home/.local/share/opencode/auth.json", "/seat-home/.local/share/opencode/tool-output/result", "/seat-home/.agent-bus/config.json", "/seat-home/.agent-bus/.env", "/seat-home/.agent-bus/keys/seat.key", "/seat-temp-other/scratch.txt", "/tmp-other/file", "/seat-home/.local/share/opencode-other/log", "/seat-home/.agent-bus-other/config.json", "/seat-home/.ssh/id_rsa"]) {
  ok(`${f} stays denied`, ocAction(p0.permission.external_directory, f) === "deny");
}
const custom = overlay("", null, { XDG_DATA_HOME: "/custom-data", AGENT_BUS_DIR: "/custom-bus", RELAY_DATA_DIR: "/ignored-bus", TRANTOR_HEAVY_GATE_BUS_DIR: "/gate-bus" }).permission.external_directory;
for (const f of ["/custom-data/opencode/log/turn.log"]) ok(`environment path ${f} is allowed`, ocAction(custom, f) === "allow");
for (const f of ["/custom-data/opencode/auth.json", "/custom-bus/.env", "/custom-bus/keys/seat.key", "/gate-bus/receipt.json", "/ignored-bus/config.json"]) ok(`environment secret/bus path ${f} is denied`, ocAction(custom, f) === "deny");
ok("XDG data override does not open unrelated data", ocAction(custom, "/custom-data/other/log") === "deny");
ok("RELAY_DATA_DIR does not grant bus access", ocAction(overlay("", null, { RELAY_DATA_DIR: "/relay-bus" }).permission.external_directory, "/relay-bus/config.json") === "deny");
const actual = join(dir, "actual"); mkdirSync(actual);
const alias = join(dir, "alias"); symlinkSync(actual, alias);
const resolved = seatPermissionOverlay("", null, {}, "/seat-home", alias).permission.external_directory;
ok("configured symlinks and their canonical targets are allowed", ocAction(resolved, join(alias, "file")) === "allow" && ocAction(resolved, join(realpathSync(actual), "file")) === "allow");
// Symlinked homes/data roots must not grant access to sibling credential files.
// A checkout under /tmp is already allowed by the independent scratch-directory rule.
// Keep explicit non-temp denial cases above; real filesystem fixtures respect that allowance.
const fixtureTemp = "/seat-temp";
const scratchRoots = [fixtureTemp, "/tmp", realpathSync("/tmp")];
const fixtureAction = (file) => scratchRoots.some((root) => file.startsWith(`${root}/`)) ? "allow" : "deny";
const secretHome = join(dir, "secret-home");
const secretData = join(secretHome, ".local", "share");
mkdirSync(join(secretHome, ".agent-bus", "keys"), { recursive: true });
mkdirSync(join(secretData, "opencode", "log"), { recursive: true });
for (const f of [join(secretHome, ".agent-bus", ".env"), join(secretHome, ".agent-bus", "keys", "seat.key"), join(secretData, "opencode", "auth.json")]) writeFileSync(f, "synthetic fixture");
const homeAlias = join(dir, "home-alias"); symlinkSync(secretHome, homeAlias);
const dataAlias = join(dir, "data-alias"); symlinkSync(secretData, dataAlias);
for (const env of [{}, { XDG_DATA_HOME: dataAlias, AGENT_BUS_DIR: join(homeAlias, ".agent-bus") }]) {
  const rules = seatPermissionOverlay("", null, env, homeAlias, fixtureTemp).permission.external_directory;
  const data = env.XDG_DATA_HOME || join(homeAlias, ".local", "share");
  for (const f of [join(homeAlias, ".agent-bus", ".env"), join(homeAlias, ".agent-bus", "keys", "seat.key"), join(data, "opencode", "auth.json")]) {
    ok(`secret alias ${f}: ${fixtureAction(f)}`, ocAction(rules, f) === fixtureAction(f));
    ok(`secret realpath ${realpathSync(f)}: ${fixtureAction(realpathSync(f))}`, ocAction(rules, realpathSync(f)) === fixtureAction(realpathSync(f)));
  }
  const logs = join(data, "opencode", "log");
  ok("log alias remains allowed", ocAction(rules, join(logs, "turn.log")) === "allow");
  ok("log realpath remains allowed", ocAction(rules, join(realpathSync(logs), "turn.log")) === "allow");
}
// Permission depends on directory scope, not filenames: scratch auth.json is allowed by design.
ok("a secret filename under an allowed temp directory is allowed by design", ocAction(p0.permission.external_directory, "/seat-temp/opencode/auth.json") === "allow");
ok("canonical OS temp path is allowed", ocAction(p0.permission.external_directory, join(realpathSync("/tmp"), "probe", "file")) === "allow");
const native = seatPermissionOverlay("").permission.external_directory;
ok("actual OS temp directory is allowed", ocAction(native, join(tmpdir(), "probe", "file")) === "allow");
const withPerm = JSON.parse(seatConfigContent(ocCompactionContent({}, 1_000_000), seatMcpOverlay(user, {}), p0));
ok("merged content carries compaction, mcp and the permission rule", !!withPerm.compaction?.auto && withPerm.mcp?.pencil?.enabled === false && withPerm.permission?.external_directory?.[rule] === "allow", JSON.stringify(withPerm));
const permOnly = JSON.parse(seatConfigContent(ocCompactionContent({ TRANTOR_OC_COMPACTION: "off" }), null, p0));
ok("compaction off, no servers to disable -> the permission rule alone", Object.keys(permOnly).join() === "permission");

rmSync(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
