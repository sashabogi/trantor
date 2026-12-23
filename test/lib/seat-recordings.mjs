// One recorded turn per agent program, written where that program keeps its own records.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { claudeTranscriptDir } from "../../lib/duty-nudges.mjs";
import { dshSessionDirName } from "../../lib/turn-usage.mjs";

const fixture = name => readFileSync(new URL(`../fixtures/turn-usage/${name}`, import.meta.url), "utf8").trim().split("\n");
const jsonl = rows => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
const stamp = ms => new Date(ms).toISOString();
const pad = n => String(n).padStart(2, "0");

export const CODEX_SID = "01a247de-1edc-7d53-a381-45238985b104";
export const KIMI_SID = "session_c6791a9b-b075-4971-ac3f-dd323a85704a";
export const OPENCODE_SID = "ses_recorded1";

function append(file, body, at) {
  appendFileSync(file, body);
  utimesSync(file, new Date(at), new Date(at));
}

function claude({ home, cwd, sid, at }) {
  const lines = fixture("claude-stream.jsonl");
  const dir = claudeTranscriptDir(cwd, home);
  mkdirSync(dir, { recursive: true });
  const step = JSON.parse(lines.find(line => JSON.parse(line).type === "assistant"));
  const side = { ...step, isSidechain: true, message: { ...step.message, model: "a-helper-model" } };
  append(join(dir, `${sid}.jsonl`), jsonl([{ ...step, timestamp: stamp(at) }, { ...side, timestamp: stamp(at) }]), at);
  return lines.join("\n");
}

function codex({ home, cwd, at }) {
  const day = new Date(at);
  const dir = join(home, ".codex", "sessions", String(day.getFullYear()), pad(day.getMonth() + 1), pad(day.getDate()));
  const file = join(dir, `rollout-2026-12-05T09-59-00-${CODEX_SID}.jsonl`);
  const turnStart = Date.parse("2026-12-05T10:00:00.000Z");
  const rows = fixture("codex-rollout.jsonl").map(line => JSON.parse(line.replaceAll("__CWD__", cwd)));
  const before = rows.filter(row => Date.parse(row.timestamp) < turnStart).map(row => ({ ...row, timestamp: stamp(at - 60_000) }));
  const during = rows.filter(row => Date.parse(row.timestamp) >= turnStart).map(row => ({ ...row, timestamp: stamp(at) }));
  // The reader matches the head of the file byte for byte, so key order is part of the recording.
  const head = existsSync(file) ? [] : before;
  mkdirSync(dir, { recursive: true });
  append(file, jsonl([...head, ...during]), at);
  return "Done.";
}

function kimi({ home, at }) {
  const dir = join(home, ".kimi-code", "sessions", "wd_seat_0123456789ab", KIMI_SID, "agents", "main");
  mkdirSync(dir, { recursive: true });
  const rows = fixture("synthetic-kimi-steps.jsonl").map(line => JSON.parse(line)).filter(row => row.type === "usage.record");
  append(join(dir, "wire.jsonl"), jsonl(rows.map(row => ({ ...row, time: at }))), at);
  return `Done.\nTo resume this session: kimi -r ${KIMI_SID}`;
}

function opencode({ home, cwd, at }) {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const dir = join(home, ".local", "share", "opencode");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "opencode.db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS message (id text PRIMARY KEY, session_id text, time_created integer, time_updated integer, data text);"
      + "CREATE TABLE IF NOT EXISTS session (id text PRIMARY KEY, directory text, time_created integer, time_updated integer);");
    db.prepare("INSERT OR REPLACE INTO session VALUES (?, ?, ?, ?)").run(OPENCODE_SID, cwd, at, at);
    db.prepare("INSERT OR REPLACE INTO session VALUES (?, ?, ?, ?)").run("ses_other", "/another/seat", at + 1000, at + 1000);
    const add = db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)");
    for (const [n, tokens] of [{ input: 10, output: 20, cache: { read: 300, write: 4 } }, { input: 1, output: 2, cache: { read: 3, write: 0 } }].entries()) {
      add.run(`msg_${at}_${n}`, OPENCODE_SID, at, at, JSON.stringify({ role: "assistant", tokens, modelID: "glm-5.3", providerID: "zai-coding-plan" }));
    }
  } finally { db.close(); }
  return "Done.";
}

function dsh({ home, cwd, at }) {
  const dir = join(home, ".dsh", "sessions", dshSessionDirName(cwd), `session-${at}`);
  mkdirSync(dir, { recursive: true });
  const usage = { inputTokens: 10, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 4 };
  const plain = join(dir, "session.jsonl");
  writeFileSync(plain, jsonl([
    { type: "session", time: at },
    { type: "assistant/chunk", time: at, data: { chunk: { type: "usage", usage } } },
    { type: "assistant/message", time: at, data: { usage } },
  ]));
  const packed = spawnSync("zstd", ["-q", "-f", plain, "-o", `${plain}.zstd`], { encoding: "utf8" });
  if (packed.status !== 0) throw new Error(`zstd failed: ${packed.stderr || packed.error?.message}`);
  utimesSync(`${plain}.zstd`, new Date(at), new Date(at));
  return "Done.";
}

const PROGRAMS = { claude, codex, kimi, opencode, dsh };

/// Records one turn of `program` at `at` and returns what the program printed.
export const recordTurn = (program, turn) => PROGRAMS[program](turn);
