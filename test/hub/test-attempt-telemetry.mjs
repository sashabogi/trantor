#!/usr/bin/env node
import assert from "node:assert/strict";
import { test } from "node:test";
import { routeInsights } from "../../hub/routes/insights.mjs";

const now = Date.now();
const commit = "a".repeat(40);
const attempt = (extra = {}) => ({
  id: "codex-8:trantor:1000:1", card: 14654, seat: "seat-a:telemetry", project: "telemetry",
  provider: "openai", model: "gpt-5.5", effort: "high", harness: "codex", taskKind: "code",
  difficulty: "hard", machine: "netcup", start: new Date(now - 1000).toISOString(),
  end: new Date(now).toISOString(), commit, outcome: "completed", infraFailure: false, tokens: 42,
  ...extra,
});
const row = (value = attempt()) => ({
  id: "1".padStart(32, "0"), v: 1, ts: now, persona: "seat-a", agent: "codex", project: "telemetry",
  machine: "netcup", turn: 1, trigger: "contract", card: 14654, model: "gpt-5.5", duration_ms: 1000,
  tokens: 42, exit: 0, effExit: 0, outcome: "completed", verdict: "done", attempt: value,
});

async function route({ method, path, body, stored = [] }) {
  let response;
  let posted = [];
  await routeInsights({
    req: { method }, res: {}, q: Object.fromEntries(new URL(path, "http://hub").searchParams), P: new URL(path, "http://hub").pathname,
    auth: { identity: { name: "seat-a:telemetry" } },
    ctx: {
      AUTH_MODE: "enforce", body: async () => body, now: () => now, scopeAllows: () => false,
      filterReadable: (_auth, rows, project) => rows.filter(row => project(row) === "telemetry"),
      turnTelemetry: {
        append: async rows => { posted = rows; return { stored: rows.length, duplicates: 0 }; },
        readRows: () => stored,
      },
      json: (_res, code, value) => { response = { code, ...value }; return true; },
    },
  });
  response.posted = posted;
  return response;
}

test("a valid nested attempt ships with its turn and unknown payload keys are stripped", async () => {
  const value = attempt({ prompt: "never retained" });
  const response = await route({ method: "POST", path: "/telemetry/turns", body: { rows: [row(value)] } });
  assert.equal(response.stored, 1);
  assert.equal(response.dropped, 0);
  assert.equal(response.posted[0].attempt.model, "gpt-5.5");
  assert.equal("prompt" in response.posted[0].attempt, false);
});

test("malformed attempts drop the row instead of accepting an unverified outcome", async () => {
  const missingFlag = attempt();
  delete missingFlag.infraFailure;
  const wrongCard = attempt({ card: 1 });
  const response = await route({ method: "POST", path: "/telemetry/turns", body: { rows: [row(missingFlag), row(wrongCard)] } });
  assert.equal(response.stored, 0);
  assert.equal(response.dropped, 2);
});

test("GET /telemetry/attempts flattens only card attempts and preserves the real model", async () => {
  const stored = [row(), { ...row(), id: "2".padStart(32, "0"), attempt: undefined }];
  const response = await route({ method: "GET", path: "/telemetry/attempts?project=telemetry&limit=10", stored });
  assert.equal(response.code, 200);
  assert.equal(response.attempts.length, 1);
  assert.equal(response.attempts[0].model, "gpt-5.5");
  assert.equal(response.attempts[0].commit, commit);
  assert.equal(response.attempts[0].infraFailure, false);
});
