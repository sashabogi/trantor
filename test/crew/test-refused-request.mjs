// #17918/#17862: a provider that says no to one request is not a dead login. The seat used to park until a restart.
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyFailure, cleanExitFailure, verdictFor } from "../../lib/classify-failure.mjs";
import { VERDICTS } from "../../lib/failure-rules.mjs";
import { isInfraFailure } from "../../lib/fitness.mjs";
import { createRefusals, refusedTurn, signedOut } from "../../lib/refused-turn.mjs";
import { PARKING_REASONS } from "../../lib/turn-policy.mjs";

// codex-23, after a 403, with exit 1.
const FLAGGED = "ERROR: This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.";
const SAID = FLAGGED.replace("ERROR: ", "");
const FORBIDDEN = "ERROR: unexpected status 403 Forbidden, url: https://chatgpt.com/backend-api/codex/responses";
const reason = (text, exit = 1) => classifyFailure(exit, text).reason;

test("the recorded refusal is about the request, with the provider's own words", () => {
  for (const text of [FLAGGED, FORBIDDEN + "\n" + FLAGGED, FLAGGED + "\nhook: Stop\ntokens used\n4,387"]) {
    const { reason, scope, next, matched } = classifyFailure(1, text);
    assert.deepEqual({ reason, scope, next, matched }, { reason: "refused", scope: "request", next: "never", matched: SAID });
  }
  assert.ok(!PARKING_REASONS.has("refused"));
  assert.ok(isInfraFailure("rejected", "refused"), "a content filter says nothing about how well the model works");
  assert.equal(verdictFor(1, 1, false, FLAGGED), "classified refused because " + SAID);
});

test("other providers' refusals read the same", () => {
  for (const text of [
    "API Error: Claude Code is unable to respond to this request, which appears to violate our Usage Policy",
    "Error: 400 The response was filtered due to the prompt triggering the content management policy.",
    "error code: content_policy_violation",
  ]) assert.equal(reason(text), "refused", text);
});

test("a 403 is only a login problem when the text names the credentials", () => {
  for (const text of [FORBIDDEN, "Error: 403 Forbidden", "HTTP 403", '{"type":"error","status":403}', "Error: Forbidden"]) assert.equal(reason(text), "refused", text);
  for (const text of ["Error: 403 Forbidden, invalid api key", "HTTP 403: token has expired", "error: 401 unauthorized",
    "Not logged in. Run codex login", "authentication_error: x"]) assert.equal(reason(text), "auth", text);
  assert.equal(reason("deleting failing tests is forbidden.\nthe lease expired\nSegmentation fault"), "crashed");
});

test("numbers and codes in text the seat only read decide nothing", () => {
  for (const text of ["  402 lib/a.mjs\n  429 lib/b.mjs\n  403 lib/c.mjs\n  401 total", "lib/server.mjs:402: return x", "took 14029 ms, 4031 rows",
    '+  if (error.status === 403) throw new Error("status 429")', "lib/auth.mjs:12:  // status 403, invalid api key",
    "> Error: 429 too many requests"]) assert.equal(reason(text + "\nSegmentation fault"), "crashed", text);
  assert.equal(reason("Error: 403 Forbidden\n" + "the build went on. ".repeat(120) + "\nSegmentation fault"), "crashed", "far above the end is history");
});

test("a bare 429 is about the pace and never parks; with words about the plan it is a used-up plan", () => {
  for (const text of ["429 too many requests, retry after 30s", "error 429", "exceeded retry limit, last status: 429 Too Many Requests", "You exceeded your rate limit"]) {
    const { reason, scope, next } = classifyFailure(1, text);
    assert.deepEqual({ reason, scope, next }, { reason: "rate-limited", scope: "account", next: "later" }, text);
  }
  for (const text of ["429 insufficient_quota", "HTTP 429: 5-hour limit reached", "Quota: api: 429: weekly limit", "error 429 usage_limit_reached"]) assert.equal(reason(text), "exhausted", text);
});

test("spoken as a status, 402 still means the plan", () => {
  for (const text of ["HTTP 402", "status code: 402"]) {
    const { reason, scope, next } = classifyFailure(1, text);
    assert.deepEqual({ reason, scope, next }, { reason: "exhausted", scope: "account", next: "at-time" }, text);
  }
});

test("a clean exit is a failure only when the error is all that was said", () => {
  assert.equal(cleanExitFailure(FLAGGED).reason, "refused");
  assert.equal(cleanExitFailure("Error: 403 Forbidden").reason, "refused");
  assert.equal(cleanExitFailure(FLAGGED, true), null, "a commit is real work");
  for (const text of ["Fixed. The page no longer answers status 403 to members.", "Added a test for the token expired message.",
    "The upload form now says when content was flagged."]) {
    assert.equal(cleanExitFailure(text), null, text);
    assert.match(verdictFor(0, 0, false, text), /^classified success/);
  }
  assert.match(verdictFor(0, 0, false, "HTTP 402 payment required", false, false, true), /^classified success/, "the ledger agrees with the runner about a commit");
});

// #17918: kimi-16, kickoff, exit 0, 445 output tokens (row 6f9635bd5fd6a3f5b2fdc0af1d0269f5). The only 403 is in the session id.
const KIMI_KICKOFF = `I’ll check the bus for an assigned contract, then read the relevant card before starting any work.
No new bus messages or assigned cards in \`todo\`, \`doing\`, or \`testing\`. Nothing to work on this turn.

To resume this session: kimi -r session_a472c738-deeb-46d5-89e8-673403443fb3`;

test("a real answer on a clean exit is never a failed login, whatever number it carries", () => {
  for (const text of [KIMI_KICKOFF, "Card #403 is done.", "The hub answers 403 to strangers and 401 without a signature, as it should."]) {
    assert.equal(cleanExitFailure(text), null, text);
    assert.equal(verdictFor(0, 0, false, text), "classified success because exit 0 with CLI output");
  }
  assert.equal(reason(KIMI_KICKOFF), "crashed", "nor when such a turn exits badly");
});

test("every verdict has a scope and a next step, and only seat or account failures park", () => {
  for (const [name, { scope, next }] of Object.entries(VERDICTS)) {
    assert.ok(["request", "seat", "account"].includes(scope) && ["later", "at-time", "when-acted", "never"].includes(next), name);
  }
  assert.deepEqual([...PARKING_REASONS].sort(), ["auth", "exhausted", "memory-isolation", "model-access", "out-of-memory", "provider-rejected"]);
});

test("a bare 403 asks the CLI about its login; an explicit refusal does not", async () => {
  const no = async () => false, gone = async () => true;
  assert.equal((await refusedTurn({ exit: 1, text: FORBIDDEN, loginGone: gone })).reason, "auth");
  assert.equal((await refusedTurn({ exit: 1, text: FORBIDDEN, loginGone: no })).reason, "refused");
  assert.equal((await refusedTurn({ exit: 1, text: FLAGGED, loginGone: () => assert.fail("asked") })).reason, "refused");
  assert.equal(await refusedTurn({ exit: 1, text: "Segmentation fault", loginGone: gone }), null);
});

test("only a plain answer from the CLI counts as signed out", async () => {
  const answers = (code, stdout = "") => (_cli, _args, _options, done) => done(code === 0 ? null : Object.assign(new Error("x"), { code }), stdout);
  assert.equal(await signedOut("codex", { run: answers(1) }), true);
  assert.equal(await signedOut("codex", { run: answers(0) }), false);
  assert.equal(await signedOut("codex", { run: answers("ENOENT") }), false);
  assert.equal(await signedOut("codex", { run: answers(null) }), false, "a timeout is no answer");
  assert.equal(await signedOut("claude", { run: answers(1, '{"loggedIn":false}') }), true);
  assert.equal(await signedOut("claude", { run: answers(0, '{"loggedIn":true}') }), false);
  assert.equal(await signedOut("claude", { run: answers(1, "boom") }), false);
  assert.equal(await signedOut("kimi", { run: () => assert.fail("no probe for it") }), false);
});

test("whoever asked hears it; for a kickoff or pulse the lead does, once per reason", async () => {
  const notified = [], alerts = [], notes = [];
  const refusals = createRefusals({ session: "codex:p", log() {}, loginGone: async () => false, orchestrator: async () => "lead:p",
    notify: async (to, text) => notified.push([to.map(a => a.from), text]), alert: async (to, text) => alerts.push([to, text]), note: async (...n) => notes.push(n) });
  await refusals.settle({ exit: 1, text: FLAGGED, trigger: "direct message", assigners: [{ from: "owner:p", id: 1 }], asked: "review it", card: 5 });
  assert.equal(notified.length, 1);
  assert.match(notified[0][1], /flagged for possible cybersecurity risk.*Not sent again.*review it/);
  assert.ok(notified[0][1].length <= 280 && notes[0][0] === 5 && !alerts.length);
  for (let i = 0; i < 3; i++) await refusals.settle({ exit: 1, text: FLAGGED, trigger: "pulse" });
  assert.equal(alerts.length, 1);
  await refusals.settle({ exit: 1, text: FLAGGED, trigger: "direct message", assigners: [{ from: "hub:duty", id: 2 }], asked: "look" });
  assert.deepEqual([alerts.length, alerts[1][0], notified.length], [2, "lead:p", 1], "the hub's own names read nothing, so the lead hears it");
});
