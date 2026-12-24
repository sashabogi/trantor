// What the hub says about a failed Capture relay call: the call, the status or network error, how
// often and since when, the next try, at most one more line an hour, and one line when it works again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { createCaptureRelay } from "../../hub/capture-relay.mjs";
import { createCaptureRelayService } from "../../hub/capture-relay-service.mjs";

const key = "relay-log-key-that-must-never-be-printed";
const start = Date.parse("2026-12-22T15:12:00Z");
const since = "2026-12-22T15:12:00Z";
const FAILED = "[trantor] Capture relay call failed: ";
const STILL = "[trantor] Capture relay call still failing: ";
const AGAIN = "[trantor] Capture relay call works again: ";
const HEARTBEAT = "PUT v1/relay/heartbeat";
const STATUS = "PUT v1/sessions/{id}/handoff/status";
const LISTING = "GET v1/handoffs?state=done";
const PASS_ORDER = [HEARTBEAT, "GET v1/handoffs?state=requested", "GET v1/handoff-replies?state=pending",
  LISTING, "GET v1/people", "GET v1/request-replies?state=pending"];
const PRIVATE = ["private-session-name", "privateReplyKey1234", "Reproduce this bug", "demo", key, "Bearer"];
const leaking = logs => logs.filter(line => PRIVATE.some(word => line.includes(word)));

// A Capture service that answers each request with what `answer` returns: [status, body], or "hang".
async function capture(run, answer) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const [status, value] = answer(req.method, req.url, raw ? JSON.parse(raw) : null);
    calls.push({ call: `${req.method} ${req.url.slice(1)}`, status, at });
    if (status === "hang") { res.writeHead(200, { "content-type": "application/json" }); res.write('{"handoffs":'); return; }
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let at = start;
  const now = () => at;
  const logs = [];
  const times = [];
  const make = options => createCaptureRelay({ now, log: line => { logs.push(line); times.push(at); }, timeoutMs: 5_000,
    service: createCaptureRelayService({ serviceUrl: `http://127.0.0.1:${server.address().port}`, key, version: "test", now }),
    intake: async () => { throw new Error("no hand-off is listed"); }, readStatuses: async () => new Map(),
    pushRoster: async () => {}, deliverTicket: async () => {}, deliverRequestReply: async () => {}, ...options });
  try { await run({ calls, logs, times, advance: ms => { at += ms; }, relay: make }); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

const ok = (method, path, body) => path === "/v1/relay/heartbeat" ? [200, { ...body, seen_at: since }]
  : path === "/v1/people" ? [200, { people: [] }] : path.startsWith("/v1/handoffs?") ? [200, { handoffs: [] }]
  : path.endsWith("-replies?state=pending") ? [200, { replies: [] }] : [404, {}];
const unauthorized = () => [401, {}];
const relayOnly = (logs, service, extra = {}) => createCaptureRelay({ now: () => start, log: line => logs.push(line),
  intake: async () => {}, readStatuses: async () => new Map(), service, ...extra });

test("against a service that answers 401 and then 200, the log names each call, the status and the recovery", async () => {
  let answer = unauthorized;
  await capture(async ({ calls, logs, times, advance, relay }) => {
    const pass = relay();
    // The relay ticks every thirty seconds; the clock here does the same.
    const run = async seconds => { for (let left = seconds; left > 0; left -= 30) { advance(30_000); await pass.tick(); } };
    const refused = (call, until = Infinity) => calls.filter(row => row.call === call && row.status === 401 && row.at <= until).length;
    const soon = call => call === HEARTBEAT || call === LISTING ? "30 s" : "10 min";
    // One line for each call in an hour window, and the count is what the service had refused by then.
    const hourly = from => {
      const lines = logs.slice(from);
      assert.equal(lines.length, PASS_ORDER.length);
      const named = lines.map(line => line.slice(STILL.length, line.indexOf(": HTTP")));
      assert.deepEqual([...named].sort(), [...PASS_ORDER].sort());
      lines.forEach((line, offset) => {
        const call = named[offset];
        assert.equal(line, `${STILL}${call}: HTTP 401 (${refused(call, times[from + offset])} times since ${since}; next try in ${soon(call)})`);
      });
    };
    await pass.tick();
    assert.deepEqual(logs, PASS_ORDER.map(call => `${FAILED}${call}: HTTP 401 (1 time since ${since}; next try in 30 s)`));
    await run(3570);
    assert.equal(logs.length, PASS_ORDER.length, "the same failure is not said again within the hour");
    await run(1020);
    hourly(PASS_ORDER.length);
    await run(3600);
    hourly(2 * PASS_ORDER.length);
    answer = ok;
    await run(600); pass.stop();
    const waited = { [HEARTBEAT]: "2 h 17 min", [LISTING]: "2 h 17 min" };
    const again = [...PASS_ORDER].sort().map(call => `${AGAIN}${call} after ${waited[call] ?? "2 h 25 min"} (failed ${refused(call)} times since ${since})`);
    assert.deepEqual(logs.slice(3 * PASS_ORDER.length).sort(), again);
    assert.deepEqual(leaking(logs), []);
  }, (method, path, body) => answer(method, path, body));
});

test("session ids, reply keys, request ids, the relay key and ticket text never reach the line", async () => {
  const session = { session_id: "private-session-name", project: "demo", state: "done", receipt: { project: "demo", tickets: {} }, status: { tickets: [] } };
  const reply = { key: "privateReplyKey1234", ticket: "private-session-name/1", kind: "answer", text: "Reproduce this bug",
    by: { id: "sam", display_name: "Sam" }, state: "pending" };
  let status = 503;
  const answer = (method, path, body) => {
    if (method === "PUT" && path !== "/v1/relay/heartbeat") return [status, status === 503 ? PRIVATE.join(" ") : {}];
    if (path === "/v1/handoffs?state=done") return [200, { handoffs: [session] }];
    if (path === "/v1/handoff-replies?state=pending") return [200, { replies: [reply] }];
    if (path === "/v1/sessions/private-session-name/handoff") return [200, { handoff: session }];
    return ok(method, path, body);
  };
  await capture(async ({ logs, advance, relay }) => {
    const pass = relay({ readStatuses: async due => new Map(due.map(row => [row.id, { tickets: [{ status: "doing" }] }])),
      readRequests: async () => [{ project: "demo", id: 7, thread: [], to: { id: "sam" } }] });
    await pass.tick();
    assert.deepEqual(logs, [
      `${FAILED}PUT v1/handoff-replies/{key}/result: HTTP 503 (1 time since ${since}; next try in 30 s)`,
      `${FAILED}${STATUS}: HTTP 503 (1 time since ${since}; next try in 1 min)`,
      `${FAILED}PUT v1/requests/{id}: HTTP 503 (1 time since ${since}; next try in 30 s)`,
    ]);
    status = 200;
    advance(60_000); await pass.tick(); pass.stop();
    assert.deepEqual(logs.slice(3), [
      `${AGAIN}PUT v1/handoff-replies/{key}/result after 1 min (failed 1 time since ${since})`,
      `${AGAIN}${STATUS} after 1 min (failed 1 time since ${since})`,
      `${AGAIN}PUT v1/requests/{id} after 1 min (failed 1 time since ${since})`,
    ]);
    assert.deepEqual(leaking(logs), []);
  }, answer);
});

test("a service that cannot be reached and a call that hangs are named with the network error or the wait", async () => {
  const closed = createServer();
  closed.listen(0, "127.0.0.1");
  await once(closed, "listening");
  const port = closed.address().port;
  await new Promise(resolve => closed.close(resolve));
  const refused = [];
  const unreachable = relayOnly(refused, createCaptureRelayService({ serviceUrl: `http://127.0.0.1:${port}`, key, version: "test" }));
  await unreachable.tick(); unreachable.stop();
  const thrice = reason => [HEARTBEAT, "GET v1/handoffs?state=requested", LISTING].map(call =>
    `${FAILED}${call}: ${reason} (1 time since ${since}; next try in 30 s)`);
  assert.deepEqual(refused, thrice("network error ECONNREFUSED"));
  const reset = [];
  const coded = relayOnly(reset, createCaptureRelayService({ serviceUrl: "http://127.0.0.1:1", key, version: "test",
    fetcher: async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error(`Bearer relay:${key}`), { code: "ECONNRESET" }) }); } }));
  await coded.tick(); coded.stop();
  assert.deepEqual(reset, thrice("network error ECONNRESET"));
  const hanging = (_url, { signal }) => new Promise((_, reject) => signal.addEventListener("abort",
    () => reject(new DOMException("This operation was aborted", "AbortError")), { once: true }));
  const slow = [];
  const patient = relayOnly(slow, createCaptureRelayService({ serviceUrl: "http://127.0.0.1:1", key, version: "test", timeoutMs: 20, fetcher: hanging }));
  await patient.tick(); patient.stop();
  assert.deepEqual(slow, thrice("no answer within 20 ms"));
  await capture(async ({ logs, relay }) => {
    const pass = relay({ timeoutMs: 50 });
    await pass.tick(); pass.stop();
    assert.deepEqual(logs, [`${FAILED}GET v1/handoffs?state=requested: no answer within 50 ms (1 time since ${since}; next try in 30 s)`]);
  }, (method, path, body) => path === "/v1/handoffs?state=requested" ? ["hang"] : ok(method, path, body));
});

test("a failure that is not an HTTP answer is named by its class or its kind, never by its message", async () => {
  const logs = [];
  const open = { tickets: [{ status: "doing" }] };
  const relay = createCaptureRelay({ now: () => start, log: line => logs.push(line), timeoutMs: 20,
    service: { heartbeat: async () => ({}), pending: async () => [], roster: async () => "{}",
      sessions: async () => [{ id: "private-session-name", receipt: { project: "demo", tickets: {} }, status: open }] },
    readStatuses: async () => { throw Object.assign(new Error(`Hub persistence is not confirmed ${key}`), { retryable: true }); },
    pushRoster: async () => { throw Object.assign(new Error(`Nope ${key}`), { hubRefusal: true }); },
    readRequests: async () => { throw new RangeError(key); } });
  await relay.tick(); relay.stop();
  assert.deepEqual(logs, [
    `${FAILED}statuses: the hub could not save (1 time since ${since}; next try in 30 s)`,
    `${FAILED}roster: refused by the hub (1 time since ${since}; next try in 30 s)`,
    `${FAILED}requests: RangeError (1 time since ${since}; next try in 30 s)`,
  ]);
  await capture(async ({ logs, relay }) => {
    const pass = relay();
    await pass.tick(); pass.stop();
    assert.deepEqual(logs, [`${FAILED}GET v1/handoffs?state=requested: ZodError (1 time since ${since}; next try in 30 s)`]);
  }, (method, path, body) => path === "/v1/handoffs?state=requested" ? [200, { handoffs: "none" }] : ok(method, path, body));
});

test("a failure that comes an hour after its last try is a new outage, not a longer old one", async () => {
  let listed = "first";
  const session = () => ({ session_id: listed, project: "demo", state: "done", receipt: { project: "demo", tickets: {} }, status: { tickets: [] } });
  const line = (word, count, from, wait) => `${word}${STATUS}: HTTP 503 (${count} time${count === 1 ? "" : "s"} since ${from}; next try in ${wait})`;
  await capture(async ({ logs, advance, relay }) => {
    const pass = relay({ readStatuses: async due => new Map(due.map(row => [row.id, { tickets: [{ status: "doing" }] }])) });
    await pass.tick();
    assert.deepEqual(logs, [line(FAILED, 1, since, "1 min")]);
    // Nobody tried for an hour, so whether the call worked in between is not known.
    listed = "second";
    advance(3_600_000); await pass.tick(); pass.stop();
    assert.deepEqual(logs.slice(1), [line(FAILED, 1, "2026-12-22T16:12:00Z", "1 min")]);
  }, (method, path, body) => method === "PUT" && path !== "/v1/relay/heartbeat" ? [503, {}]
    : path === "/v1/handoffs?state=done" ? [200, { handoffs: [session()] }] : ok(method, path, body));
});

test("stopping the relay mid-call says nothing", async () => {
  const logs = [];
  const relay = relayOnly(logs, { heartbeat: signal => new Promise((_, reject) => signal.addEventListener("abort",
    () => reject(new Error("This operation was aborted")), { once: true })) });
  const pass = relay.tick();
  relay.stop();
  await pass;
  assert.deepEqual(logs, []);
});
