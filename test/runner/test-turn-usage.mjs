#!/usr/bin/env node
// trantor turn-usage drill — hermetic. Fixture sqlite db in a temp dir, real lib logic; the real
// ~/.local/share/opencode db is never opened. Runs under `node test/run.mjs --only runner`.
// #14663: fixtures carry the REAL shapes and the sqlite reads run through node's built-in SQLite —
// netcup has no sqlite3 binary, so a CLI-only reader fails there silently.
import { cpSync, mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createContext, runInContext } from "node:vm";
import { sumOcRows, sqliteRows, ocTurnUsage, ocSessionId, kimiTurnUsage, codexTurnUsage, claudeTurnUsage, kimiStepInput, kimiTurnModel, dshUsageFromEvent, sumDshLog, dshSessionDirName, dshTurnUsage, usageTotal } from "../../lib/turn-usage.mjs";
import { codexSessionId } from "../../lib/herdr-integration.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? "" : `\n          ${extra}`}`); cond ? pass++ : fail++; };
console.log("# trantor turn-usage drill");

// node:sqlite is the primary reader (engines promise only >=18, so it may be absent on old node).
let DatabaseSync = null;
try { DatabaseSync = createRequire(import.meta.url)("node:sqlite").DatabaseSync; } catch {}
const HAS_SQLITE3 = spawnSync("sqlite3", ["-version"], { encoding: "utf8" }).status === 0;
const CAN_DB = !!DatabaseSync || HAS_SQLITE3;   // no engine at all: the db blocks skip, never crash
// A run() that is NOT the lib's own spawnSync reference pins the CLI path — same contract the
// failure-injection tests below rely on.
const cliRun = (cmd, args, opts) => spawnSync(cmd, args, opts);

let n = 0;
function tmpdb() {
  const dir = mkdtempSync(join(tmpdir(), `tt-usage-${n++}-`));
  return { dir, db: join(dir, "opencode.db") };
}
// opencode's real message schema; rows carry the real assistant data shape (glm-5.3, zai-coding-plan).
function makeDb(db, rows, sessions = []) {
  const sql = [
    "CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);",
    ...rows.map((r, i) => `INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('msg_${i}', '${r.sid}', ${r.t}, ${r.t}, '${r.data.replaceAll("'", "''")}');`),
    "CREATE TABLE session (id text PRIMARY KEY, directory text, time_created integer, time_updated integer);",
    ...sessions.map((s) => `INSERT INTO session (id, directory, time_created, time_updated) VALUES ('${s.id}', '${s.directory.replaceAll("'", "''")}', ${s.created}, ${s.updated});`),
  ].join("\n");
  if (DatabaseSync) {
    const w = new DatabaseSync(db);
    try { w.exec(sql); } finally { w.close(); }
    return db;
  }
  const r = spawnSync("sqlite3", [db], { input: sql, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`fixture db failed: ${r.stderr}`);
  return db;
}
// The REAL shapes: opencode assistant rows carry a tokens object with total/input/output/reasoning
// plus cost/modelID/providerID (glm-5.3 on zai-coding-plan, copied from a live session row).
const realTokens = (i, o, cr, cw, re = 0) => JSON.stringify({ total: i + o + cr + cw + re, input: i, output: o, reasoning: re, cache: { write: cw, read: cr } });
const realAssistant = (tokensJson) => JSON.stringify({ role: "assistant", mode: "build", agent: "build", variant: "high", tokens: JSON.parse(tokensJson), cost: 0, modelID: "glm-5.3", providerID: "zai-coding-plan" });
const tokens = (i, o, cr, cw) => realAssistant(realTokens(i, o, cr, cw));

// Execute the runner's actual provider selection and row attachment, not a copy of its ternary.
const runner = readFileSync(new URL("../../bin/crew-runner.mjs", import.meta.url), "utf8");
const usageStart = runner.indexOf("  const usage = cli.pinned && sid ?");
const usageLineEnd = runner.indexOf("  if (usage) tokens = usageTotal(usage);", usageStart);
const usageEnd = runner.indexOf("\n", usageLineEnd);
const attachStart = runner.indexOf("  if (usage) telemetryRow.usage = usage;");
const attachEnd = runner.indexOf("\n", attachStart);
const usageSource = runner.slice(usageStart, usageEnd);
const attachSource = runner.slice(attachStart, attachEnd);
function runnerRow({ driver, agent = driver, pinned = false, sid = "", home = "", cwd = "", since = 0, until = 0, envelope = "", output = "", ocDb = "" }) {
  const context = createContext({ cli: { pinned }, AGENT: agent, DRIVER: driver, sid, OC_DB: ocDb, t0: since,
    Date: { now: () => until }, homedir: () => home, TURN_DIR: cwd, join, tokens: 0, lastEnvelope: envelope, ownOut: output,
    ocTurnUsage, dshTurnUsage, codexTurnUsage, kimiTurnUsage, claudeTurnUsage, usageTotal });
  runInContext(`${usageSource}\nconst telemetryRow = { tokens };\n${attachSource}\nglobalThis.result = { usage, tokens, row: telemetryRow };`, context);
  return JSON.parse(JSON.stringify(context.result));
}

console.log("\nParser (sqlite rows -> usage):");
{
  ok("sums one row", JSON.stringify(sumOcRows("10|20|300|4")) === JSON.stringify({ input: 10, output: 20, cacheRead: 300, cacheWrite: 4 }));
  ok("sums many rows", sumOcRows("10|20|300|4\n1|2|3|0").input === 11 && true);
  const s = sumOcRows("10|20|300|4\n1|2|3|0");
  ok("...all four fields", s.output === 22 && s.cacheRead === 303 && s.cacheWrite === 4, JSON.stringify(s));
  ok("absent field (empty) counts 0", sumOcRows("10||300|").cacheRead === 300 && sumOcRows("10||300|").input === 10);
  ok("no rows = null (unknown, never 0)", sumOcRows("") === null && sumOcRows(null) === null);
  ok("corrupt number poisons to null", sumOcRows("10|twenty|300|4") === null);
  ok("wrong column count poisons to null", sumOcRows("10|20|300") === null);
  ok("negative number poisons to null", sumOcRows("-10|20|300|4") === null);
  ok("usageTotal", usageTotal({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }) === 10 && usageTotal(null) === 0);
}

console.log("\nsqliteRows, both engines (node:sqlite primary, sqlite3 CLI fallback):");
if (CAN_DB) {
  const { dir, db } = tmpdb();
  makeDb(db, [], []);
  ok("node path: missing db = null", !DatabaseSync || sqliteRows(join(dir, "gone.db"), "SELECT 1;") === null);
  if (!DatabaseSync) console.log("  (node:sqlite absent on this node — CLI fallback only)");
  else {
    ok("node path reads rows as value arrays",
      JSON.stringify(sqliteRows(db, "SELECT 10 AS c0, '' AS c1, 300 AS c2, NULL AS c3;")) === JSON.stringify([[10, "", 300, null]]),
      JSON.stringify(sqliteRows(db, "SELECT 10 AS c0, '' AS c1, 300 AS c2, NULL AS c3;")));
    ok("node path: zero rows = [] (unknown upstream)", JSON.stringify(sqliteRows(db, "SELECT 1 WHERE 0;")) === "[]");
    ok("node path: bad SQL = null", sqliteRows(db, "SELECT nope;") === null);
  }
  if (HAS_SQLITE3) {
    ok("CLI fallback reads list-mode rows as split values",
      JSON.stringify(sqliteRows(db, "SELECT 10, '', 300;", cliRun)) === JSON.stringify([["10", "", "300"]]),
      JSON.stringify(sqliteRows(db, "SELECT 10, '', 300;", cliRun)));
    ok("CLI fallback: nonzero exit = null", sqliteRows(db, "SELECT nope;", () => ({ status: 1, stderr: "x" })) === null);
  }
  ok("CLI fallback: spawner throw = null", sqliteRows(db, "SELECT 1;", () => { throw new Error("boom"); }) === null);
}

console.log("\nReader over a fixture sqlite db (real row shapes):");
{
  const { db } = tmpdb();
  const SID = "ses_fixture01", T = 1_700_000_000_000;
  makeDb(db, [
    { sid: SID, t: T + 1000, data: realAssistant(realTokens(15087, 14, 256, 0, 10)) },     // real glm-5.3 row
    { sid: SID, t: T + 2000, data: realAssistant(realTokens(697, 65, 15104, 0, 118)) },    // real glm-5.3 row
    { sid: SID, t: T - 5000, data: tokens(999, 999, 999, 999) },  // before the turn — must drop
    { sid: SID, t: T + 3000, data: JSON.stringify({ role: "assistant" }) }, // no tokens object
    { sid: SID, t: T + 1500, data: JSON.stringify({ role: "user", tokens: { input: 777 } }) }, // wrong role
    { sid: "ses_other999", t: T + 1000, data: tokens(888, 888, 888, 888) },  // other session
    { sid: SID, t: T + 2500, data: tokens(0, 0, 0, 0) },          // real reported zero
  ]);
  const u = ocTurnUsage(db, SID, T, T + 10_000);
  ok("sums only this session's in-window assistant rows",
    JSON.stringify(u) === JSON.stringify({ input: 15784, output: 79, cacheRead: 15360, cacheWrite: 0 }), JSON.stringify(u));
  ok("window excludes newer rows too", ocTurnUsage(db, SID, T + 10_001, T + 20_000) === null);
  ok("bad session id = null", ocTurnUsage(db, "not-a-sid", T, T + 10_000) === null);
  ok("empty session id = null", ocTurnUsage(db, "", T, T + 10_000) === null);
  ok("missing db file = null", ocTurnUsage(join(tmpdb().dir, "nope.db"), SID, T, T + 10_000) === null);
  ok("non-finite window = null", ocTurnUsage(db, SID, NaN, T + 10_000) === null);
  ok("inverted window = null", ocTurnUsage(db, SID, T + 10_000, T) === null);
  ok("spawner failure = null", ocTurnUsage(db, SID, T, T + 10_000, () => { throw new Error("boom"); }) === null);
  ok("sqlite error = null", ocTurnUsage(db, SID, T, T + 10_000, () => ({ status: 1, stderr: "no such table" })) === null);
  ok("error object = null", ocTurnUsage(db, SID, T, T + 10_000, () => ({ error: new Error("spawn"), status: null })) === null);
  if (DatabaseSync) ok("empty schema (node engine) = null", ocTurnUsage(join(tmpdb().dir, "bare.db"), SID, T, T + 10_000) === null);
}

console.log("\nReal-reader smoke (the ocSid mechanics, unmocked):");
{
  const { db } = tmpdb();
  const SID = "ses_real01", T = 1_700_000_500_000;
  makeDb(db, [{ sid: SID, t: T + 100, data: tokens(5, 6, 7, 8) }]);
  const u = ocTurnUsage(db, SID, T, T + 1000);
  ok("default reader path sums correctly",
    JSON.stringify(u) === JSON.stringify({ input: 5, output: 6, cacheRead: 7, cacheWrite: 8 }), JSON.stringify(u));
  if (HAS_SQLITE3) {
    const c = ocTurnUsage(db, SID, T, T + 1000, cliRun);
    ok("CLI fallback path sums correctly",
      JSON.stringify(c) === JSON.stringify({ input: 5, output: 6, cacheRead: 7, cacheWrite: 8 }), JSON.stringify(c));
  }
  ok("fixture file was actually created", existsSync(db));
  const row = runnerRow({ driver: "glm", pinned: true, sid: SID, ocDb: db, since: T, until: T + 1000 });
  ok("the opencode runner row carries all four usage fields",
    JSON.stringify(row.row) === JSON.stringify({ tokens: 26, usage: { input: 5, output: 6, cacheRead: 7, cacheWrite: 8 } }), JSON.stringify(row));
}

console.log("\nocSessionId (the resume pin, by worktree directory):");
{
  const { dir, db } = tmpdb();
  const WT = join(dir, "wt");
  mkdirSync(WT, { recursive: true });
  makeDb(db, [], [
    { id: "ses_older0000", directory: WT, created: 1000, updated: 2000 },
    { id: "ses_newer0000", directory: WT, created: 3000, updated: 9000 },
    { id: "ses_otherdir0", directory: join(dir, "elsewhere"), created: 3000, updated: 9999 },
  ]);
  ok("newest session row for the worktree wins", ocSessionId(db, [WT]) === "ses_newer0000");
  ok("a second spelling (realpath) matches too", ocSessionId(db, [join(dir, "unrelated"), WT]) === "ses_newer0000");
  ok("unknown directory = empty, fail-open", ocSessionId(db, [join(dir, "never-was")]) === "");
  ok("no spellings = empty", ocSessionId(db, []) === "" && ocSessionId(db, null) === "");
  ok("missing db = empty", ocSessionId(join(dir, "gone.db"), [WT]) === "");
  makeDb(join(dir, "corrupt.db"), [], [{ id: "not-a-ses-id", directory: WT, created: 1, updated: 2 }]);
  ok("non-session id shape rejected", ocSessionId(join(dir, "corrupt.db"), [WT]) === "");
  makeDb(join(dir, "quote.db"), [], [{ id: "ses_quoted000", directory: `${WT}'s "twin"`, created: 1, updated: 5 }]);
  ok("quoted directory spelling is escaped", ocSessionId(join(dir, "quote.db"), [`${WT}'s "twin"`]) === "ses_quoted000");
}

console.log("\nkimi turn usage over the REAL wire excerpt fixture:");
{
  // Real excerpt of kimi-9's session_2c1af00c (one full trantor turn): 88 usage.record events,
  // kimi-code/k3.1-pro. Copied into the real sessions layout <root>/<wd>/<sid>/agents/main.
  const KIMI_SID = "session_2c1af00c-b9b4-4f5a-bd45-d56549a8044f";
  const home = mkdtempSync(join(tmpdir(), `tt-usage-kimi-${n++}-`));
  const root = join(home, ".kimi-code", "sessions");
  const wireDir = join(root, "wd_kimi-9_7d665ed6105f", KIMI_SID, "agents", "main");
  mkdirSync(wireDir, { recursive: true });
  cpSync(new URL("../fixtures/turn-usage/kimi-wire.jsonl", import.meta.url), join(wireDir, "wire.jsonl"));
  const SINCE = 1796327020842, UNTIL = 1796328281517;   // metadata.created_at .. turn_recorded.time
  const u = kimiTurnUsage(root, KIMI_SID, SINCE, UNTIL);
  ok("sums the turn's 88 real per-step records (millions, matching the provider)",
    JSON.stringify(u) === JSON.stringify({ input: 179684, output: 44265, cacheRead: 11470436, cacheWrite: 0 }), JSON.stringify(u));
  ok("window bounds are inclusive", kimiTurnUsage(root, KIMI_SID, 1796327035046, 1796327044943).output === 778);
  ok("after the turn = null (unknown, never 0)", kimiTurnUsage(root, KIMI_SID, UNTIL + 1, UNTIL + 60_000) === null);
  ok("unknown sid = null", kimiTurnUsage(root, "session_gone", SINCE, UNTIL) === null);
  ok("empty sid = null", kimiTurnUsage(root, "", SINCE, UNTIL) === null);
  ok("non-finite window = null", kimiTurnUsage(root, KIMI_SID, NaN, UNTIL) === null);
  ok("inverted window = null", kimiTurnUsage(root, KIMI_SID, UNTIL, SINCE) === null);
  ok("missing sessions root = null", kimiTurnUsage(join(root, "nope"), KIMI_SID, SINCE, UNTIL) === null);
  const cap = kimiStepInput(root, KIMI_SID, SINCE);
  ok("the cap still reads the LAST record", JSON.stringify(cap) === JSON.stringify({ input: 467, output: 261, cacheRead: 191938, cacheWrite: 0 }), JSON.stringify(cap));
  ok("the model reads the real provider id", kimiTurnModel(root, KIMI_SID, SINCE) === "kimi-code/k3.1-pro");
  const row = runnerRow({ driver: "kimi", sid: KIMI_SID, home, since: SINCE, until: UNTIL });
  ok("the kimi runner row carries the structured turn sum",
    JSON.stringify(row.row) === JSON.stringify({ tokens: usageTotal(u), usage: u }), JSON.stringify(row));
}

console.log("\ncodex turn usage over a real-shaped rollout fixture and the runner write:");
{
  const SID = "01a247de-1edc-7d53-a381-45238985b104";
  const home = mkdtempSync(join(tmpdir(), `tt-usage-codex-${n++}-`));
  const root = join(home, ".codex", "sessions");
  const dir = join(root, "2026", "12", "05");
  const cwd = join(home, "seat");
  mkdirSync(dir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const fixture = readFileSync(new URL("../fixtures/turn-usage/codex-rollout.jsonl", import.meta.url), "utf8").replaceAll("__CWD__", cwd);
  const rollout = join(dir, `rollout-2026-12-05T09-59-00-${SID}.jsonl`);
  writeFileSync(rollout, fixture);
  const SINCE = Date.parse("2026-12-05T10:00:00.000Z");
  const UNTIL = Date.parse("2026-12-05T10:01:01.000Z");
  const NOW = Date.parse("2026-12-05T10:02:00.000Z");
  utimesSync(rollout, new Date(NOW - 1000), new Date(NOW - 1000));
  const discoveredSid = codexSessionId(root, cwd, SINCE, { nowMs: NOW });
  ok("discovers the Codex exec v7 session id from the real rollout filename", discoveredSid === SID, discoveredSid);
  const otherSid = "123e4567-e89b-42d3-a456-426614174001";
  const other = join(dir, `rollout-2026-12-05T10-01-30-${otherSid}.jsonl`);
  writeFileSync(other, [
    JSON.stringify({ timestamp: "2026-12-05T10:01:30.000Z", type: "session_meta", payload: { id: otherSid, cwd } }),
    JSON.stringify({ timestamp: "2026-12-05T10:01:40.000Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 900, cached_input_tokens: 800, output_tokens: 7 } } } }),
  ].join("\n") + "\n");
  utimesSync(other, new Date(NOW), new Date(NOW));
  const u = codexTurnUsage(root, discoveredSid, cwd, SINCE, UNTIL, { nowMs: NOW });
  ok("sums this session's three steps and splits non-cache input from cacheRead",
    JSON.stringify(u) === JSON.stringify({ input: 30000, output: 95, cacheRead: 250000, cacheWrite: 0 }), JSON.stringify(u));
  ok("a newer rollout for the same cwd cannot replace the pinned session", u.input === 30000);
  ok("token_count with no usage is unknown, never zero", codexTurnUsage(root, SID, cwd, SINCE, SINCE + 2000, { nowMs: NOW }) === null);
  ok("unknown session id = null", codexTurnUsage(root, otherSid.slice(0, -1) + "2", cwd, SINCE, UNTIL, { nowMs: NOW }) === null);
  ok("wrong cwd = null", codexTurnUsage(root, SID, join(home, "other"), SINCE, UNTIL, { nowMs: NOW }) === null);
  ok("after the rollout window = null", codexTurnUsage(root, SID, cwd, NOW + 1, NOW + 2000, { nowMs: NOW }) === null);
  ok("non-finite and inverted windows = null", codexTurnUsage(root, SID, cwd, NaN, UNTIL, { nowMs: NOW }) === null
    && codexTurnUsage(root, SID, cwd, UNTIL, SINCE, { nowMs: NOW }) === null);

  const row = runnerRow({ driver: "codex", sid: discoveredSid, home, cwd, since: SINCE, until: UNTIL });
  ok("the runner records the same structured usage and total on its turn row",
    JSON.stringify(row.row) === JSON.stringify({ tokens: 280095, usage: { input: 30000, output: 95, cacheRead: 250000, cacheWrite: 0 } }), JSON.stringify(row));
  const missing = runnerRow({ driver: "codex", sid: SID, home, cwd, since: SINCE, until: SINCE + 2000 });
  ok("the runner omits usage entirely when the rollout has none", !Object.prototype.hasOwnProperty.call(missing.row, "usage"), JSON.stringify(missing));
}

console.log("\nclaude stream-json result usage and the runner write:");
{
  const fixture = readFileSync(new URL("../fixtures/turn-usage/claude-stream.jsonl", import.meta.url), "utf8");
  const expected = { input: 46, output: 1763, cacheRead: 212183, cacheWrite: 32220 };
  ok("reads the final result usage, keeping non-cache input separate",
    JSON.stringify(claudeTurnUsage(fixture)) === JSON.stringify(expected), JSON.stringify(claudeTurnUsage(fixture)));
  const envelope = fixture.trim().split("\n").at(-1);
  ok("the single JSON result envelope has the same mapping",
    JSON.stringify(claudeTurnUsage(envelope)) === JSON.stringify(expected));
  ok("assistant usage without a result is unknown, never zero",
    claudeTurnUsage(fixture.trim().split("\n").slice(0, -1).join("\n")) === null);
  ok("a result without usage is absent", claudeTurnUsage('{"type":"result","subtype":"success"}') === null);
  ok("corrupt usage poisons the read", claudeTurnUsage('{"type":"result","usage":{"input_tokens":-1}}') === null);
  const row = runnerRow({ driver: "claude", envelope: fixture });
  ok("the claude runner row carries result usage and its total",
    JSON.stringify(row.row) === JSON.stringify({ tokens: 246212, usage: expected }), JSON.stringify(row));
  const streamed = runnerRow({ driver: "claude", output: fixture });
  ok("the runner also reads a captured stream-json result", JSON.stringify(streamed.row.usage) === JSON.stringify(expected));
  const missing = runnerRow({ driver: "claude", envelope: "" });
  ok("the claude runner omits usage when no result carries it", !Object.prototype.hasOwnProperty.call(missing.row, "usage"), JSON.stringify(missing));
}

console.log("\ndsh event parser and log sum:");
{
  const chunk = { type: "assistant/chunk", time: 500, data: { turn: 1, step: 1, chunk: { type: "usage", usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 300 } } } };
  const msg = { type: "assistant/message", time: 500, data: { turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 300 } } };
  ok("assistant/message carries usage", JSON.stringify(dshUsageFromEvent(msg)) === JSON.stringify({ input: 10, output: 20, cacheRead: 300, cacheWrite: 0 }));
  ok("assistant/chunk carries NONE (its double-count twin)", dshUsageFromEvent(chunk) === null);
  ok("non-usage events carry none", dshUsageFromEvent({ type: "session", data: {} }) === null);
  const log = [
    JSON.stringify({ type: "session", id: "session-x", time: 100 }),
    JSON.stringify(chunk),
    JSON.stringify(msg),
    JSON.stringify({ type: "assistant/message", time: 9000, data: { usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 } } }),
    "{ broken json",
    JSON.stringify({ type: "assistant/message", time: 99000, data: { usage: { inputTokens: 555 } } }),
    "",
  ].join("\n");
  const s = sumDshLog(log, 0, 10_000);
  ok("window filters the far-future step; chunk copy not double-counted; junk skipped",
    JSON.stringify(s) === JSON.stringify({ input: 11, output: 22, cacheRead: 303, cacheWrite: 4 }), JSON.stringify(s));
  ok("no events in window = null", sumDshLog(log, 50_000, 60_000) === null);
  ok("empty log = null", sumDshLog("", 0, 10_000) === null);
  ok("dir name encodes cwd with / -> -, wrapped with dashes", dshSessionDirName("/Users/x/.agent-bus/wt/dsh") === "--Users-x-.agent-bus-wt-dsh--");
}

console.log("\ndsh reader over a fixture zstd session log:");
{
  const home = mkdtempSync(join(tmpdir(), `tt-usage-dsh-${n++}-`));
  const root = join(home, ".dsh", "sessions");
  const cwd = "/tmp/tt-seat/dsh";
  const dir = join(root, dshSessionDirName(cwd));
  const T = 1_700_000_000_000;
  const mkSession = (name, events) => {
    const sd = join(dir, name); // mkdirSync recursive returns the FIRST dir created, not the leaf
    mkdirSync(sd, { recursive: true });
    const plain = join(sd, "session.jsonl");
    writeFileSync(plain, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const zst = join(sd, "session.jsonl.zstd");
    const z = spawnSync("zstd", ["-q", "-f", "-o", zst, plain], { encoding: "utf8" });
    if (z.status !== 0) throw new Error(`fixture zstd failed: ${z.stderr}`);
    return zst;
  };
  const step = (t, i, o, cr, cw) => ({ type: "assistant/message", time: T + t, data: { usage: { inputTokens: i, outputTokens: o, cacheReadTokens: cr, cacheWriteTokens: cw } } });
  mkSession("session-fix1", [
    { type: "session", time: T },
    { type: "assistant/chunk", time: T + 100, data: { chunk: { type: "usage", usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 300 } } } },
    step(100, 10, 20, 300, 0),
    step(200, 1, 2, 3, 4),
    step(90_000, 777, 777, 777, 777),
  ]);
  const u = dshTurnUsage(root, cwd, T, T + 10_000);
  ok("sums in-window steps from the real zstd decode",
    JSON.stringify(u) === JSON.stringify({ input: 11, output: 22, cacheRead: 303, cacheWrite: 4 }), JSON.stringify(u));
  ok("unknown cwd = null", dshTurnUsage(root, "/tmp/never-was/dsh", T, T + 10_000) === null);
  ok("empty window = null", dshTurnUsage(root, cwd, T + 500_000, T + 600_000) === null);
  ok("non-finite window = null", dshTurnUsage(root, cwd, NaN, T) === null);
  ok("decoder failure = null", dshTurnUsage(root, cwd, T, T + 10_000, () => ({ status: 1, stderr: "boom" })) === null);
  // a log whose last write predates the window can hold no in-window event; the reader must skip it
  const old = mkSession("session-old", [step(-60_000, 5, 5, 5, 5)]);
  utimesSync(old, new Date(T - 120_000), new Date(T - 120_000));
  const u2 = dshTurnUsage(root, cwd, T, T + 10_000);
  ok("stale-mtime log skipped, live log still summed",
    JSON.stringify(u2) === JSON.stringify({ input: 11, output: 22, cacheRead: 303, cacheWrite: 4 }), JSON.stringify(u2));
  const row = runnerRow({ driver: "dsh", home, cwd, since: T, until: T + 10_000 });
  ok("the dsh runner row carries structured usage", JSON.stringify(row.row) === JSON.stringify({ tokens: 340, usage: u2 }), JSON.stringify(row));
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
