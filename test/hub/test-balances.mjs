// trantor balance feature tests — pure helpers (isLow/fmtBalance/fetchBalances skip) + hub POST/GET
// round-trip with low-flagging and profile→subscription merge. Hermetic: temp data dir, no network
// for the hub tests (adapters are verified live separately).
import { chmodSync, existsSync, mkdtempSync, writeFileSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { isLow, fmtBalance, fetchBalances, qwenResetFromMessage, snapshotPayload, DEFAULT_LOW, USAGE_WINDOW_STALE_MS, resetMs, fmtReset, resetPhrase, keptReadingExpired } from "../../lib/balances.mjs";
import { KIMI_HOST_UNKNOWN_MESSAGE, KIMI_TOKEN_EXPIRED_MESSAGE, readKimiHost } from "../../lib/kimi-auth.mjs";
import { detectedCliBalanceRows } from "../../lib/providers.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

let fail = 0; const ok = (c, m) => { console.log((c ? "✓" : "✗ FAIL") + " " + m); if (!c) fail++; };

// --- pure helpers ---
ok(isLow({ ok: true, remaining: 2, currency: "USD" }) === true, "isLow: $2 USD < $5 default → low");
ok(isLow({ ok: true, remaining: 9, currency: "USD" }) === false, "isLow: $9 USD ≥ $5 → not low");
ok(isLow({ ok: true, remaining: 10, currency: "CNY" }) === true, "isLow: ¥10 < ¥35 default → low");
ok(isLow({ ok: false, error: "x" }) === false, "isLow: errored entry → never low");
ok(isLow({ ok: true, remaining: null }) === false, "isLow: unlimited (null) → never low");
ok(isLow({ ok: true, remaining: 1, currency: "USD" }, { USD: 0.5 }) === false, "isLow: respects custom threshold");
ok(fmtBalance({ ok: true, label: "DeepSeek", remaining: 3.5, currency: "CNY", kind: "prepaid" }).includes("¥3.50"), "fmtBalance: CNY symbol + 2dp");
ok(fmtBalance({ ok: false, label: "Kimi", error: "401" }).includes("⚠"), "fmtBalance: errored shows warning");
ok(fmtBalance({ ok: true, label: "Sub", kind: "subscription", remaining: null }).includes("subscription"), "fmtBalance: subscription label");
// quota kind
ok(isLow({ ok: true, kind: "quota", remainingPct: 8 }) === true, "isLow: quota 8% < 15% default → low");
ok(isLow({ ok: true, kind: "quota", remainingPct: 99 }) === false, "isLow: quota 99% → not low");
ok(isLow({ ok: true, kind: "quota", remainingPct: 40 }, DEFAULT_LOW, 50) === true, "isLow: quota respects custom pct (40<50)");
// #7413 — qwen's active plan carries no number; the line prints the adapter's detail, not "unknown".
ok(fmtBalance({ ok: true, label: "Qwen", kind: "quota", plan: "token plan", remainingPct: null, detail: "plan active (remaining % is console-only)" }) === "Qwen (token plan): plan active (remaining % is console-only)", "fmtBalance: active plan with a console-only gauge prints the detail");
ok(fmtBalance({ ok: true, label: "Qwen", kind: "quota", plan: "token plan", remainingPct: null }) === "Qwen (token plan): quota unknown", "fmtBalance: no number and no detail is still quota unknown");
ok(fmtBalance({ ok: true, label: "Qwen", kind: "quota", plan: "token plan", remainingPct: 0, detail: "7-day token plan exhausted", resetTime: Date.now() + 3 * 86400e3 }).startsWith("Qwen (token plan): 0% left · resets"), "fmtBalance: the exhausted wall still prints 0% left with the reset");
ok(isLow({ ok: true, kind: "quota", remainingPct: null }) === false, "isLow: quota unknown% → never low");
ok(fmtBalance({ ok: true, kind: "quota", label: "Kimi Code", plan: "intermediate", remainingPct: 99 }).includes("99% left"), "fmtBalance: quota shows % left + plan");

// #12010 — the pushed snapshot carries the machine key and the provider profile.
{
  const snap = snapshotPayload([{ provider: "deepseek" }], { machine: "MacBook", profile: { deepseek: { plan: "api", tier: "api" } }, ts: 5 });
  ok(snap.machine === "MacBook" && snap.ts === 5 && snap.balances.length === 1 && snap.balances[0].machine === "MacBook", "snapshotPayload: carries machine on snapshot and rows, ts and balances");
  ok(snap.profile.deepseek?.tier === "api", "snapshotPayload: carries the provider profile");
  ok(snapshotPayload([], { machine: "m", profile: null }).profile && Object.keys(snapshotPayload([], { machine: "m", profile: null }).profile).length === 0, "snapshotPayload: a missing profile becomes {}");
  ok(snapshotPayload([], { machine: "m", profile: {}, by: "s" }).by === "s" && !("by" in snapshotPayload([], { machine: "m", profile: {} })), "snapshotPayload: by only when given");
}

// --- #6131: Qwen token-plan probe — the reset-time parser, then the adapter live against a mock
// gateway (its own base URL is overridable via env.QWEN_BASE_URL, no real network) ---
{
  const now = Date.parse("2026-09-03T00:00:00Z");
  ok(qwenResetFromMessage("The quota will reset at 09-09 14:32:00 UTC.", now) === Date.UTC(2026, 8, 9, 14, 32, 0),
    "qwenResetFromMessage: MM-DD HH:MM:SS UTC parsed with the current year assumed");
  const rolled = qwenResetFromMessage("reset at 01-01 00:00 UTC", now);
  ok(rolled === Date.UTC(2027, 0, 1, 0, 0, 0), "qwenResetFromMessage: a date already past this year rolls to next year");
  ok(qwenResetFromMessage("no reset time in here") === null, "qwenResetFromMessage: no match → null, never a guess");

  // mock gateway: /models answers auth, /chat/completions answers the quota gate
  let mode = "exhausted";
  const gw = http.createServer((req, res) => {
    if (req.url.startsWith("/models")) {
      if (req.headers.authorization !== "Bearer good-key") { res.writeHead(401); return res.end(JSON.stringify({ error: { code: "invalid_api_key" } })); }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: "qwen-max" }] }));
    }
    if (req.url.startsWith("/chat/completions")) {
      if (mode === "exhausted") {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "3600" });
        return res.end(JSON.stringify({ error: { code: "insufficient_quota", message: "reset at 09-09 10:32:00 UTC" } }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ choices: [] }));
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => gw.listen(0, "127.0.0.1", r));
  const QWEN_BASE_URL = `http://127.0.0.1:${gw.address().port}`;

  mode = "exhausted";
  const spent = await fetchBalances({ QWEN_API_KEY: "good-key", QWEN_BASE_URL }, { only: ["qwen"] });
  const qRow = spent.find((r) => r.provider === "qwen");
  ok(qRow?.ok === true && qRow.remainingPct === 0, `fetchBalances: qwen 429 insufficient_quota → remainingPct 0 (got ${JSON.stringify(qRow)})`);
  ok(qRow?.resetTime > Date.now(), "fetchBalances: qwen exhausted row carries a future resetTime (from retry-after)");
  ok(isLow(qRow) === true, "isLow: qwen row at 0% → low, same as Kimi Code's quota shape");
  ok(fmtBalance(qRow).includes("Qwen") && fmtBalance(qRow).includes("0% left"), "fmtBalance: qwen row reads like Kimi Code's");

  mode = "active";
  const active = await fetchBalances({ QWEN_API_KEY: "good-key", QWEN_BASE_URL }, { only: ["qwen"] });
  const aRow = active.find((r) => r.provider === "qwen");
  ok(aRow?.ok === true && aRow.remainingPct === null, "fetchBalances: qwen gate passed → remainingPct unknown (console-only), not a guess");
  ok(isLow(aRow) === false, "isLow: unknown qwen % → never low");

  const bad = await fetchBalances({ QWEN_API_KEY: "wrong-key", QWEN_BASE_URL }, { only: ["qwen"] });
  const bRow = bad.find((r) => r.provider === "qwen");
  // The /models auth check runs first and fails soft the same as any adapter's HTTP error — never a crash.
  ok(bRow?.ok === false && /401/.test(bRow.error), `fetchBalances: qwen bad key → errored row, not a crash (got ${JSON.stringify(bRow)})`);

  gw.close();
}

// --- windows rows (#5570: Claude scoped limits + Codex real windows, Orca parity) ---
// Shapes captured LIVE (#5570): oauth/usage limits[] weekly_scoped → a named scoped window;
// wham/usage primary/secondary → 5h/7d with unix-second resets (normalized to ms upstream).
const claudeWin = { ok: true, label: "Claude", kind: "windows", windows: [
  { name: "5h", usedPct: 8, resetsAt: new Date(Date.now() + 5 * 3600e3).toISOString() },
  { name: "7d", usedPct: 30, resetsAt: new Date(Date.now() + 3 * 86400e3).toISOString() },
  { name: "Fable", usedPct: 37, resetsAt: new Date(Date.now() + 3 * 86400e3).toISOString(), scoped: true },
] };
const cw = fmtBalance(claudeWin);
ok(cw.includes("5h 8% used") && cw.includes("Fable 37% used"), "fmtBalance: windows row spells the scoped Fable segment");
const codexWin = { ok: true, label: "Codex", kind: "windows", windows: [
  { name: "5h", usedPct: 61, resetsAt: Date.now() + 12 * 60e3 },
  { name: "7d", usedPct: 25, resetsAt: Date.now() + 5.8 * 86400e3 },
] };
ok(fmtBalance(codexWin).includes("5h 61% used"), "fmtBalance: codex windows row reads like claude's");
ok(isLow(codexWin) === false, "isLow: 61%/25% used → not low");
ok(isLow({ ok: true, kind: "windows", windows: [{ name: "5h", usedPct: 91 }] }) === true, "isLow: 91% used window (9% left < 15%) → low");

// Claude OAuth: a fake 200 → 429 endpoint, injected clock, last-good disk cache and backoff.
{
  const home = mkdtempSync(join(tmpdir(), "trantor-claude-usage-"));
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(home, ".agent-bus"), { recursive: true });
  const token = "claude-test-token";
  writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: token } }));
  const started = Date.parse("2026-12-09T12:00:00Z");
  let now = started;
  let requests = 0;
  let status = 200;
  const usage = {
    five_hour: { utilization: 10, resets_at: "2026-12-09T17:00:00Z" },
    seven_day: { utilization: 49, resets_at: "2026-12-16T12:00:00Z" },
    limits: [{ kind: "weekly_scoped", percent: 40, resets_at: "2026-12-16T12:00:00Z", scope: { model: { display_name: "Fable" } } }],
  };
  const endpoint = http.createServer((req, res) => {
    requests++;
    ok(req.headers.authorization === `Bearer ${token}` && req.headers["anthropic-beta"] === "oauth-2025-04-20",
      "Claude OAuth: the usage request authenticates with the local token and OAuth beta header");
    res.writeHead(status, { "content-type": "application/json", "retry-after": "900" });
    res.end(status === 200 ? JSON.stringify(usage) : JSON.stringify({ error: { message: "rate limited" } }));
  });
  await new Promise(resolve => endpoint.listen(0, "127.0.0.1", resolve));
  const livePath = join(home, ".agent-bus", "usage-claude-live.json");
  const writeLive = (ts, fiveHour, sevenDay) => writeFileSync(livePath, JSON.stringify({
    ts, fiveHour: { used_percentage: fiveHour, resets_at: Math.floor((started + 5 * 3600e3) / 1000) },
    sevenDay: { used_percentage: sevenDay, resets_at: Math.floor((started + 7 * 86400e3) / 1000) },
  }));
  writeLive(started - 60_000, 20, 50);
  const read = async () => (await fetchBalances({}, {
    only: ["claude"], home, now: () => now, random: () => 0,
    claudeUsageUrl: `http://127.0.0.1:${endpoint.address().port}/api/oauth/usage`,
  })).find(row => row.provider === "claude");

  const fresh = await read();
  ok(fresh?.ok === true && fresh.windows.find(w => w.name === "5h")?.usedPct === 10,
    "Claude OAuth: a fresh 200 supersedes an older status-line session window");
  ok(fresh.windows.every(w => w.observedAt === started && w.ageMs === 0 && w.stale === false),
    "Claude OAuth: every fresh window carries observedAt, ageMs and stale");

  now = started + 5 * 60_000;
  status = 429;
  writeLive(started + 4 * 60_000, 22, 51);
  const refused = await read();
  ok(requests === 2 && refused?.ok === true, "Claude OAuth: the first call after five minutes polls and accepts a cached fallback");
  ok(refused.windows.find(w => w.name === "5h")?.usedPct === 22 && refused.windows.find(w => w.name === "7d")?.usedPct === 51,
    "Claude OAuth: newer status-line session and weekly windows win on a 429");
  const fable = refused.windows.find(w => w.name === "Fable");
  ok(fable?.usedPct === 40 && fable.observedAt === started && fable.ageMs === 5 * 60_000 && fable.stale === false,
    "Claude OAuth: 200 then 429 keeps model-scoped Fable from OAuth with its own age");

  await read();
  now += 5 * 60_000 + 1;
  await read();
  ok(requests === 2, "Claude OAuth: neither a tight retry nor a poll inside Retry-After reaches the endpoint");

  now = started + 36 * 60_000;
  const stale = await read();
  const oldFable = stale.windows.find(w => w.name === "Fable");
  ok(requests === 3 && oldFable?.usedPct === 40 && oldFable.ageMs === 36 * 60_000 && oldFable.stale === true,
    "Claude OAuth: a poll after Retry-After reuses Fable and marks it stale after thirty minutes");
  ok(stale.windows.find(w => w.name === "5h")?.stale === true && USAGE_WINDOW_STALE_MS === 30 * 60_000,
    "Claude OAuth: stale marking also covers an old status-line window");
  ok(fmtBalance(stale).includes("Fable 40% used · 36m old · STALE"), "fmtBalance: cached windows display their age and stale state");

  writeLive(now - 2 * 60_000, 25, 53);
  const split = await read();
  const splitSevenDay = split.windows.find(w => w.name === "7d");
  const splitFable = split.windows.find(w => w.name === "Fable");
  ok(splitSevenDay?.usedPct === 53 && splitSevenDay.ageMs === 2 * 60_000 && splitSevenDay.stale === false,
    "Claude OAuth: fresh status-line weekly window stays unstale while OAuth is throttled");
  ok(splitFable?.usedPct === 40 && splitFable.observedAt === started && splitFable.ageMs === 36 * 60_000 && splitFable.stale === true,
    "Claude OAuth: cached Fable keeps its own stale age alongside fresh status-line windows");

  const cachePath = join(home, ".agent-bus", "usage-claude-oauth.json");
  const cache = readFileSync(cachePath, "utf8");
  const published = JSON.stringify(snapshotPayload([stale], { machine: "mac", profile: {}, ts: now }));
  ok(!cache.includes(token) && !published.includes(token), "Claude OAuth: neither the disk cache nor the published record contains the access token");
  ok(JSON.parse(cache).observedAt === started && JSON.parse(cache).response.limits[0].scope.model.display_name === "Fable",
    "Claude OAuth: the token-free disk cache retains the last good response and its observation time");
  ok((statSync(cachePath).mode & 0o777) === 0o600, "Claude OAuth: the usage cache is private to the machine user");
  await new Promise(resolve => endpoint.close(resolve));
}

// --- fetchBalances is scoped to the configured profile, NOT ambient env keys ---
// #17509: Kimi Code is read-only for Trantor. The access token is used exactly as Kimi Code wrote
// it, against the host Kimi Code's own config names; Trantor never refreshes the login (a second
// refresher races Kimi's rotating refresh tokens) and never picks a host by region default — that
// default once sent an overseas login's refresh token to the other region's OAuth host.
{
  const home = mkdtempSync(join(tmpdir(), "trantor-kimi-oauth-"));
  const credentials = join(home, ".kimi-code", "credentials");
  mkdirSync(credentials, { recursive: true });
  const credentialPath = join(credentials, "kimi-code.json");
  const resetTime = Date.now() + 60 * 60e3;
  const usages = {
    user: { membership: { level: "LEVEL_CODING" } },
    limits: [{ window: { duration: 5, timeUnit: "hours" }, detail: { limit: 100, remaining: 25, resetTime } }],
  };
  let usageRequests = 0;
  let oauthPosts = 0;
  let expectedToken = "kimi-oauth-token";
  const api = http.createServer((req, res) => {
    if (req.url === "/api/oauth/token") { oauthPosts++; res.writeHead(400); return res.end("{}"); }
    usageRequests++;
    ok(req.method === "GET" && req.url === "/coding/v1/usages", "Kimi OAuth: the probe is one read-only GET /usages");
    ok(req.headers.authorization === `Bearer ${expectedToken}`, "Kimi OAuth: the usage request carries the access_token exactly as written");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(usages));
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${api.address().port}`;
  const env = { KIMI_CODE_BASE_URL: `${base}/coding/v1` };
  const jwt = (payload) => `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.y`;
  const exp = (secondsFromNow) => Math.floor(Date.now() / 1000) + secondsFromNow;
  const noTemp = () => readdirSync(credentials).filter((name) => name.includes(".tmp")).length === 0;
  const writeCreds = (data, mode = 0o640) => { writeFileSync(credentialPath, JSON.stringify(data)); chmodSync(credentialPath, mode); };

  writeCreds({ access_token: "kimi-oauth-token", refresh_token: "kimi-refresh", expires_at: Date.now() + 60 * 60e3 });
  const rows = await fetchBalances(env, { only: ["kimi"], home });
  const kimi = rows.find((row) => row.provider === "kimi");
  ok(kimi?.ok && kimi.via === "oauth", "Kimi OAuth: credentials file enables a row without KIMI_API_KEY");
  ok(kimi?.kind === "quota" && kimi.remainingPct === 25, "Kimi OAuth: remainingPct comes from left/limit in the 5h window, not weekly quota");
  ok(kimi?.resetTime === resetTime, "Kimi OAuth: row uses the 5h window resetTime");
  ok(kimi?.host === `${base}/coding/v1`, "Kimi OAuth: the row names the host that was contacted");

  // An expired access token: no request, no refresh, no write-back — Kimi Code renews it itself.
  const expiredFixture = { access_token: "expired-oauth-token", refresh_token: "original-refresh-token",
    expires_at: exp(-900), expires_in: 900, scope: "kimi-code", token_type: "Bearer" };
  writeCreds(expiredFixture);
  const requestsBefore = usageRequests;
  const [expired] = await fetchBalances(env, { only: ["kimi"], home });
  ok(expired?.ok === false && expired.reason === "token_expired" && expired.via === "oauth"
    && expired.error === KIMI_TOKEN_EXPIRED_MESSAGE,
    "Kimi OAuth: an expired access token reports token_expired — never a refresh, never 'usage unread'");
  ok(usageRequests === requestsBefore && oauthPosts === 0, "Kimi OAuth: an expired token makes no network call at all");
  ok(readFileSync(credentialPath, "utf8") === JSON.stringify(expiredFixture) && (statSync(credentialPath).mode & 0o777) === 0o640 && noTemp(),
    "Kimi OAuth: the credential file is untouched — same bytes, same mode, no temporary file");
  ok(!expired.error.includes("original-refresh-token") && !expired.error.includes("expired-oauth-token"),
    "Kimi OAuth: the error leaks no tokens");

  // The token's own exp is what the API enforces: a JWT past it reads expired with no expires_at beside it.
  writeCreds({ access_token: jwt({ iss: "kimi-auth", exp: exp(-5) }), refresh_token: "r" });
  const [jwtExpired] = await fetchBalances(env, { only: ["kimi"], home });
  ok(jwtExpired?.ok === false && jwtExpired.reason === "token_expired" && usageRequests === requestsBefore,
    "Kimi OAuth: a JWT past its exp claim reads token_expired without a request");
  const liveJwt = jwt({ iss: "kimi-auth", exp: exp(900) });   // built once: two builds can straddle a second
  writeCreds({ access_token: liveJwt, refresh_token: "r" });
  expectedToken = liveJwt;
  const [jwtLive] = await fetchBalances(env, { only: ["kimi"], home });
  ok(jwtLive?.ok && jwtLive.remainingPct === 25 && usageRequests === requestsBefore + 1,
    "Kimi OAuth: a JWT still inside its exp reads the real quota");

  // A refresh-only credential: nothing to read with, and Trantor must not mint an access token.
  writeCreds({ access_token: "", refresh_token: "only-refresh", expires_at: 0 });
  const [refreshOnly] = await fetchBalances(env, { only: ["kimi"], home });
  ok(refreshOnly?.ok === false && refreshOnly.reason === "token_expired" && usageRequests === requestsBefore + 1 && oauthPosts === 0,
    "Kimi OAuth: a refresh-only credential is token_expired — no POST /api/oauth/token, ever");
  ok(noTemp() && JSON.parse(readFileSync(credentialPath, "utf8")).access_token === "",
    "Kimi OAuth: a refresh-only credential is left exactly as it was");

  // --- the host: Kimi Code's own config, then an explicit KIMI_CODE_BASE_URL, never a region default ---
  // A fetch stub stands in for the network, so the real host names are asserted without a packet.
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    seen.push({ url: String(url), method: init.method || "GET" });
    return new Response(JSON.stringify(usages), { status: 200, headers: { "content-type": "application/json" } });
  };
  const hosts = () => seen.map((s) => new URL(s.url).hostname);
  const macHome = () => {
    const dir = mkdtempSync(join(tmpdir(), "trantor-kimi-mac-"));
    mkdirSync(join(dir, ".kimi-code", "credentials"), { recursive: true });
    writeFileSync(join(dir, ".kimi-code", "credentials", "kimi-code.json"),
      JSON.stringify({ access_token: jwt({ iss: "kimi-auth", region: "overseas", exp: exp(900) }), refresh_token: "r" }));
    return dir;
  };
  const writeConfig = (dir, providerLines) => writeFileSync(join(dir, ".kimi-code", "config.toml"),
    ['default_model = "kimi-code/k3.1-pro"', "", ...providerLines].join("\n"));
  const MAC = [
    '[providers."managed:kimi-code"]', 'type = "kimi"', 'base_url = "https://api.kimi.ai/coding/v1"', "",
    '[providers."managed:kimi-code".oauth]', 'storage = "file"', 'oauth_host = "https://auth.kimi.ai"', "",
    '[services.moonshot_search]', 'base_url = "https://api.moonshot.cn/v1"', "",
  ];
  const REMOTE = [
    '[providers."managed:kimi-code"]', 'type = "kimi"', 'base_url = "https://api.kimi.com/coding/v1"', "",
    '[providers."managed:kimi-code".oauth]', 'storage = "file"', 'key = "oauth/kimi-code"', "",
  ];
  try {
    // The Mac: token iss "kimi-auth", config.toml on auth.kimi.ai / api.kimi.ai.
    const mac = macHome();
    writeConfig(mac, MAC);
    const [macRow] = await fetchBalances({}, { only: ["kimi"], home: mac });
    ok(macRow?.ok && macRow.host === "https://api.kimi.ai/coding/v1", "Kimi host: the managed provider's base_url in config.toml is the host");
    ok(seen.length === 1 && seen[0].method === "GET" && seen[0].url === "https://api.kimi.ai/coding/v1/usages",
      "Kimi host: exactly one GET to api.kimi.ai — no refresh POST");
    ok(hosts().every((h) => h.endsWith(".kimi.ai"))       && !seen.some((s) => /kimi\.com/.test(s.url)),
      "Kimi host: only *.kimi.ai is contacted for an overseas login — never *.kimi.com");
    ok(readKimiHost(mac, {}).oauthHost === "https://auth.kimi.ai", "Kimi host: the managed provider's oauth_host is read from its .oauth table");

    // No config and no env: no network call, and the row says the host is unknown.
    seen.length = 0;
    const bare = macHome();
    const [bareRow] = await fetchBalances({}, { only: ["kimi"], home: bare });
    ok(seen.length === 0 && bareRow?.ok === false && bareRow.reason === "host_unknown" && bareRow.error === KIMI_HOST_UNKNOWN_MESSAGE,
      "Kimi host: no config and no env → no network call; the row says 'Kimi host unknown'");
    writeFileSync(join(bare, ".kimi-code", "region"), "global\n");
    const [markerRow] = await fetchBalances({}, { only: ["kimi"], home: bare });
    ok(seen.length === 0 && markerRow?.reason === "host_unknown",
      "Kimi host: a region marker alone names no host — Trantor does not map a region to an endpoint");

    // An explicit KIMI_CODE_BASE_URL outranks the file; Trantor follows whichever names the host.
    const envWins = macHome();
    writeConfig(envWins, MAC);
    await fetchBalances({ KIMI_CODE_BASE_URL: "http://127.0.0.1:9/coding/v1/" }, { only: ["kimi"], home: envWins });
    ok(seen.length === 1 && seen[0].url === "http://127.0.0.1:9/coding/v1/usages", "Kimi host: an explicit KIMI_CODE_BASE_URL wins over config.toml");

    seen.length = 0;
    const mainland = macHome();
    writeConfig(mainland, REMOTE);
    const [mainlandRow] = await fetchBalances({}, { only: ["kimi"], home: mainland });
    ok(mainlandRow?.ok && mainlandRow.host === "https://api.kimi.com/coding/v1"
      && hosts().every((h) => h.endsWith(".kimi.com")) && !seen.some((s) => /kimi\.ai/.test(s.url)),
      "Kimi host: a mainland config contacts only *.kimi.com — Trantor follows Kimi Code, it never chooses");
  } finally {
    globalThis.fetch = realFetch;
  }
  await new Promise((resolve) => api.close(resolve));
}

const noProfile = await fetchBalances({ OPENROUTER_API_KEY: "x", KIMI_API_KEY: "y" });
ok(Array.isArray(noProfile) && noProfile.length === 0, "fetchBalances: no `only` (no profile) → empty even with keys present (no scraping, no network)");
const notConfigured = await fetchBalances({ OPENROUTER_API_KEY: "x" }, { only: ["deepseek", "claude"] });
// Assert the INTENT (no .env scraping), not a row count: claude is in the profile and its
// keyless OAuth adapter may legitimately produce a row on a machine with Claude Code installed
// (latent since 0.18.15 — this suite hadn't run since that adapter landed).
ok(!notConfigured.find(e => e.provider === "openrouter"), "fetchBalances: OpenRouter key in env but NOT in profile → skipped (the .env-scraping bug fix)");
ok(!notConfigured.find(e => e.provider === "deepseek"), "fetchBalances: deepseek configured but no key → still skipped");
const noKey = await fetchBalances({}, { only: ["deepseek"] });
ok(noKey.length === 0, "fetchBalances: provider configured but no key in env → skipped (no network)");

// Claude/Codex are registry-detected machine logins, independent of the optional quota profile.
// Fake binary + auth + probe prove all three gates without touching the operator or the network.
const detectedHome = mkdtempSync(join(tmpdir(), "trantor-bal-detected-"));
const detectedBin = join(detectedHome, "bin");
mkdirSync(join(detectedHome, ".codex"), { recursive: true });
mkdirSync(join(detectedHome, ".kimi-code", "credentials"), { recursive: true });
mkdirSync(detectedBin, { recursive: true });
writeFileSync(join(detectedBin, "codex"), "#!/bin/sh\nexit 0\n");
chmodSync(join(detectedBin, "codex"), 0o755);
writeFileSync(join(detectedBin, "kimi"), "#!/bin/sh\nexit 0\n");
chmodSync(join(detectedBin, "kimi"), 0o755);
writeFileSync(join(detectedHome, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "fake-token" } }));
writeFileSync(join(detectedHome, ".kimi-code", "credentials", "kimi-code.json"), JSON.stringify({ access_token: "fake-kimi", refresh_token: "fake-ref" }));
const detectedRows = await detectedCliBalanceRows({
  home: detectedHome,
  path: `${detectedBin}:/usr/bin:/bin`,
  env: {},
  probe: async (provider) => provider === "codex"
    ? { provider: "codex", label: "Codex", kind: "windows", ok: true, windows: [{ name: "5h", usedPct: 12 }] }
    : provider === "kimi"
      ? { provider: "kimi", label: "Kimi Code", kind: "quota", ok: true, via: "oauth", remainingPct: 84 }
      : null,
});
ok(!existsSync(join(detectedHome, ".agent-bus", "profile.json")), "registry balance detection: fixture has no quota profile entry");
ok(detectedRows.some((entry) => entry.provider === "codex" && entry.ok),
  "registry balance detection: logged-in Codex produces a row without a profile entry");
ok(detectedRows.some((entry) => entry.provider === "kimi" && entry.ok && entry.remainingPct === 84),
  "registry balance detection: logged-in Kimi produces a row without a profile entry");

// --- hub POST/GET /balances round-trip ---
const dir = mkdtempSync(join(tmpdir(), "trantor-bal-"));
mkdirSync(join(dir, ".agent-bus"), { recursive: true });
// Seed a profile: API providers under test must be here. Claude is deliberately declared but has no
// snapshot row, proving a profile entry alone cannot manufacture a CLI-login balance row.
writeFileSync(join(dir, ".agent-bus", "profile.json"), JSON.stringify({ providers: {
  claude: { plan: "max", tier: "capped-sub" }, kimi: { plan: "coding-plan", tier: "capped-sub" },
  openrouter: { plan: "api", tier: "api" }, deepseek: { plan: "api", tier: "api" }, zai: { plan: "coding-plan", tier: "capped-sub" },
} }));
const hub = await startTestHub({ ticks: true, dir });
const post = (p, b) => fetch(hub.base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then(r => r.json());
const get = (p) => fetch(hub.base + p).then(r => r.json());

await post("/balances", { ts: 1000, by: "old:trantor", balances: [{ provider: "openrouter", label: "OpenRouter", kind: "prepaid", ok: true, remaining: 99, currency: "USD" }] });
await post("/balances", { ts: 2000, by: "new:trantor", balances: [
  { provider: "openrouter", label: "OpenRouter", kind: "prepaid", ok: true, remaining: 11.68, currency: "USD" },
  { provider: "deepseek", label: "DeepSeek", kind: "prepaid", ok: true, remaining: 2.10, currency: "USD" },
  { provider: "zai", label: "Z.ai (GLM)", kind: "quota", ok: true, remainingPct: 6, plan: "GLM Coding Max" },
  { provider: "codex", label: "Codex", kind: "windows", ok: true, windows: [{ name: "5h", usedPct: 12 }] },
  { provider: "agy", label: "Gemini", kind: "windows", ok: true, signedIn: true, quotaGroup: "Gemini Models", windows: [{ name: "5h", usedPct: 1 }, { name: "7d", usedPct: 1 }] },
  { provider: "moonshot", label: "Kimi (Moonshot)", kind: "prepaid", ok: false, error: "HTTP 401" },
  { provider: "xai", label: "xAI", kind: "prepaid", ok: true, remaining: 99, currency: "USD" },   // NOT in profile
] });
const g = await get("/balances");
ok(!g.entries.find(e => e.provider === "xai"), "hub: xAI NOT in profile → filtered out of /balances (no .env scraping)");
ok(g.by === "new:trantor", "hub: newer snapshot wins (latest writer)");
const or = g.entries.find(e => e.provider === "openrouter");
const ds = g.entries.find(e => e.provider === "deepseek");
ok(or && or.remaining === 11.68 && or.low === false, "hub: OpenRouter $11.68 not low");
ok(ds && ds.low === true, "hub: DeepSeek $2.10 flagged low");
const zai = g.entries.find(e => e.provider === "zai");
ok(zai && zai.kind === "quota" && zai.low === true, "hub: Z.ai quota 6% flagged low");
ok(g.lowCount === 2, `hub: lowCount=2 (DeepSeek + Z.ai) (got ${g.lowCount})`);
const kimi = g.entries.find(e => e.provider === "moonshot");
ok(kimi && kimi.kind === "subscription", "hub: errored Kimi reconciled to subscription (profile kimi=coding-plan)");
const claude = g.entries.find(e => e.provider === "claude");
ok(!claude, "hub: Claude profile entry alone does not manufacture a CLI-login row");
const codex = g.entries.find(e => e.provider === "codex");
ok(codex?.kind === "windows", "hub: detected Codex row survives without a quota profile entry");
const gemini = g.entries.find(e => e.provider === "agy");
ok(gemini?.kind === "windows" && gemini.windows.length === 2, "hub: detected Gemini row survives without a quota profile entry");
ok(g.entries.filter(e => e.provider === "moonshot" || e.provider === "kimi").length === 1, "hub: no duplicate Kimi/Moonshot entry");

// older snapshot must not clobber newer
await post("/balances", { ts: 500, balances: [{ provider: "openrouter", label: "OpenRouter", kind: "prepaid", ok: true, remaining: 0.01, currency: "USD" }] });
const g2 = await get("/balances");
ok(g2.entries.find(e => e.provider === "openrouter").remaining === 11.68, "hub: stale snapshot rejected (kept newer)");

// --- #12010: one snapshot per machine, filtered by that machine's own posted profile ---
await post("/balances", { ts: 3000, by: "mac:a", machine: "MacBook", profile: { deepseek: { plan: "api", tier: "api" }, mistral: { plan: "api", tier: "api" } },
  balances: [{ provider: "mistral", label: "Mistral", kind: "prepaid", ok: true, remaining: 40, currency: "USD" },
    { provider: "deepseek", label: "DeepSeek", kind: "prepaid", ok: true, remaining: 20, currency: "USD" }] });
await post("/balances", { ts: 4000, by: "mac:b", machine: "MacMini", profile: { openrouter: { plan: "api", tier: "api" } },
  balances: [{ provider: "openrouter", label: "OpenRouter", kind: "prepaid", ok: true, remaining: 7, currency: "USD" }] });
const gA = await get("/balances?machine=MacBook");
ok(gA.by === "mac:a" && gA.ts === 3000, "machine: MacBook reads its own snapshot even though MacMini pushed later");
ok(gA.entries.some(e => e.provider === "mistral" && e.remaining === 40), "machine: a provider only in the posted profile is shown though the hub's profile file lacks it");
ok(!gA.entries.some(e => e.provider === "openrouter"), "machine: MacBook does not see MacMini's providers");
const gB = await get("/balances?machine=MacMini");
ok(gB.by === "mac:b" && gB.entries.length === 1 && gB.entries[0].provider === "openrouter", "machine: MacMini reads its own snapshot");
const gL = await get("/balances");
ok(gL.by === "mac:b" && gL.ts === 4000, "machine: GET without machine still returns the legacy latest push");
const gU = await get("/balances?machine=Nobody");
ok(gU.by === "mac:b", "machine: an unknown machine falls back to the legacy snapshot");
await post("/balances", { ts: 100, machine: "MacBook", balances: [] });
ok((await get("/balances?machine=MacBook")).ts === 3000, "machine: an older push for a machine is rejected");

// #15114: GET /balances refreshes per-window ageMs and stale from observedAt at read time.
{
  const readNow = Date.now();
  await post("/balances", {
    ts: readNow,
    by: "mac:age",
    machine: "AgeMac",
    profile: { claude: { plan: "max", tier: "capped-sub" } },
    balances: [{
      provider: "claude", label: "Claude", kind: "windows", ok: true,
      windows: [
        { name: "7d", usedPct: 49, resetsAt: readNow + 5 * 86400e3, observedAt: readNow - 3 * 60_000, ageMs: 0, stale: false },
        { name: "Fable", usedPct: 40, resetsAt: readNow + 5 * 86400e3, scoped: true, observedAt: readNow - 45 * 60_000, ageMs: 0, stale: false },
      ],
    }],
  });
  const gAge = await get("/balances?machine=AgeMac");
  const cAge = gAge.entries.find(e => e.provider === "claude");
  const w7d = cAge?.windows?.find(w => w.name === "7d");
  const wFable = cAge?.windows?.find(w => w.name === "Fable");
  ok(w7d?.observedAt === readNow - 3 * 60_000 && w7d.ageMs >= 3 * 60_000 && w7d.stale === false,
    "hub: GET /balances refreshes fresh window ageMs from observedAt");
  ok(wFable?.observedAt === readNow - 45 * 60_000 && wFable.ageMs >= 45 * 60_000 && wFable.stale === true,
    "hub: GET /balances marks a 45m-old cached Fable window stale at read time");
}

// per-machine snapshots survive a hub restart (JSON store whitelist)
await hub.tick("persist");
await hub.stop();
const hub2 = await startTestHub({ ticks: true, dir });
const gR = await fetch(hub2.base + "/balances?machine=MacBook").then(r => r.json());
ok(gR.by === "mac:a" && gR.entries.some(e => e.provider === "mistral"), "machine: the per-machine snapshot and its profile persist across a hub restart");
await hub2.stop();
const hub3 = await startTestHub({ ticks: true, dir });
hub.base = hub3.base; hub.stop = () => hub3.stop();

// --- hub guard: an old/buggy client can't inject an inflated cc-subagent cost (v0.17.37) ---
const bogus = await post("/task", { project: "guardp", title: "subagent: recall memory", status: "done",
  source: "cc-subagent", costKind: "subagent-notional", costUsd: 46554, tokens: { cacheRead: 65953e6, input: 0, output: 0, cacheWrite: 0 }, by: "x:guardp" });
ok(bogus.task && bogus.task.costUsd === null && bogus.task.tokens === null, "hub: implausible cc-subagent cost ($46k/66B cache-read) rejected → null");
const fine = await post("/task", { project: "guardp", title: "general-purpose: build feature", status: "done",
  source: "cc-subagent", costKind: "subagent-notional", costUsd: 12.5, tokens: { cacheRead: 20e6, input: 1e6, output: 5e5, cacheWrite: 0 }, by: "x:guardp" });
ok(fine.task && fine.task.costUsd === 12.5, "hub: plausible cc-subagent cost ($12.50/20M) kept");

// #13919: Claude Code's statusline reports resets_at in epoch SECONDS; read as ms it is 1970.
const secs = Math.floor((Date.now() + 4.4 * 86400e3) / 1000);
ok(resetMs(secs) === secs * 1000, "resetMs: an epoch-seconds reset becomes ms");
ok(resetMs("2026-12-09T23:59:59Z") === Date.parse("2026-12-09T23:59:59Z") && resetMs(null) === null, "resetMs: ISO parses, null stays null");
ok(fmtReset(secs) === "4d", `fmtReset: an epoch-seconds reset reads as the real future reset (got ${fmtReset(secs)})`);

// #17509 — a reset already behind us has no countdown. The Mac footer said "resets soon" for two
// days past its window: "soon" promised a reset that had already happened.
{
  const now = Date.now();
  ok(fmtReset(now - 1000) === "" && fmtReset("not-a-time") === "" && fmtReset(null) === "",
    "fmtReset: a reset already past, garbage or absent has no countdown — never 'soon'");
  ok(fmtReset(now + 25 * 60e3, now) === "25m" && fmtReset(now + 90 * 60e3, now) === "2h" && fmtReset(now + 3 * 86400e3, now) === "3d",
    "fmtReset: under an hour reads in minutes, then hours, then days");
  ok(resetPhrase(now - 1000, now) === "reset time passed" && resetPhrase(null, now) === ""
    && resetPhrase(now + 90 * 60e3, now) === "resets in 2h" && resetPhrase("2026-12-26T04:43:32.542640Z", Date.parse("2026-12-21T04:43:32.542640Z")) === "resets in 5d",
    "resetPhrase: 'resets in X' while ahead, 'reset time passed' once the window rolled over, '' when absent — an ISO reset (Kimi) included");
  const quota = { ok: true, kind: "quota", label: "Kimi Code", plan: "coding", remainingPct: 2, window: "7-day", resetTime: now - 2 * 86400e3, via: "oauth" };
  ok(fmtBalance(quota, now) === "Kimi Code (coding): 2% left in 7-day window · reset time passed · via oauth"
    && !fmtBalance(quota, now).includes("soon"),
    "fmtBalance: a quota row whose window rolled over says so instead of 'resets soon'");
  const live = { ...quota, remainingPct: 96, resetTime: now + 5 * 86400e3 };
  ok(fmtBalance(live, now) === "Kimi Code (coding): 96% left in 7-day window · resets in 5d · via oauth", "fmtBalance: a live window still reads 'resets in 5d'");

  // A kept last-good reading expires with its observation or with its window's reset.
  const fresh = { kind: "quota", observedAt: now - 60e3, resetTime: now + 3600e3 };
  ok(keptReadingExpired(fresh, now) === false, "keptReadingExpired: a minute-old reading of a live window still describes now");
  ok(keptReadingExpired({ ...fresh, observedAt: now - USAGE_WINDOW_STALE_MS - 1 }, now) === true, "keptReadingExpired: older than the stale horizon is expired");
  ok(keptReadingExpired({ ...fresh, resetTime: now - 1 }, now) === true, "keptReadingExpired: a quota window whose reset passed is expired however recent the reading");
  ok(keptReadingExpired({ kind: "quota", resetTime: now + 3600e3 }, now) === true, "keptReadingExpired: a reading that cannot be dated is expired");
  ok(keptReadingExpired({ kind: "prepaid", observedAt: now - 60e3 }, now) === false, "keptReadingExpired: a dated non-quota reading has no window to outlive");
  const mac = { ...quota, observedAt: now - 3 * 86400e3, stale: true, probeError: "Kimi Code token refresh rejected (HTTP 400 invalid_grant)" };
  ok(keptReadingExpired(mac, now) === true, "keptReadingExpired: the Mac's three-day-old 2% with a two-day-past reset is expired");
}

await hub.stop();
console.log(fail ? `\n${fail} FAILED` : "\nALL PASS");
process.exit(fail ? 1 : 0);
