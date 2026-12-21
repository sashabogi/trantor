#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fetchBalances, fmtBalance } from "../../lib/balances.mjs";
import {
  KIMI_CREDENTIAL_ARTIFACT,
  KIMI_HOST_UNKNOWN_MESSAGE,
  KIMI_TOKEN_EXPIRED_MESSAGE,
  kimiAccessTokenExpiry,
  kimiMachinesFromCapacity,
  kimiManagedProvider,
  kimiSignedOutMessage,
  kimiTokenClaims,
  readKimiAuth,
  readKimiHost,
} from "../../lib/kimi-auth.mjs";
import { providerStatus } from "../../lib/providers.mjs";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const OUT = join(ROOT, ".agent-bus-out");
mkdirSync(OUT, { recursive: true });

function mkFixture(t, prefix = "kimi-auth-") {
  const dir = mkdtempSync(join(OUT, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeKimiCreds(home, content) {
  const dir = join(home, ".kimi-code", "credentials");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "kimi-code.json"), JSON.stringify(content));
}

function writeKimiRaw(home, text) {
  const dir = join(home, ".kimi-code", "credentials");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "kimi-code.json"), text);
}

function mkStubBin(dir, scripts) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const [name, body] of Object.entries(scripts)) {
    const file = join(bin, name);
    writeFileSync(file, body);
    chmodSync(file, 0o755);
  }
  return bin;
}

function runAsync(script, args, env, cwd = ROOT) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(ROOT, script), ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("readKimiAuth: empty file, missing file, invalid JSON, legacy folder alone, and filled tokens", (t) => {
  const missing = mkFixture(t);
  assert.equal(readKimiAuth(missing).signedIn, false);
  assert.equal(readKimiAuth(missing).state, "missing");

  const empty = mkFixture(t);
  writeKimiCreds(empty, { access_token: "", refresh_token: "", expires_at: 0 });
  assert.equal(readKimiAuth(empty).signedIn, false);
  assert.equal(readKimiAuth(empty).present, false);
  assert.equal(readKimiAuth(empty).state, "empty");

  const whitespace = mkFixture(t);
  writeKimiCreds(whitespace, { access_token: "   ", refresh_token: "\n\t" });
  assert.equal(readKimiAuth(whitespace).signedIn, false);

  const corrupt = mkFixture(t);
  writeKimiRaw(corrupt, "{not-json");
  assert.equal(readKimiAuth(corrupt).signedIn, false);
  assert.equal(readKimiAuth(corrupt).state, "invalid");

  const legacyDirOnly = mkFixture(t);
  mkdirSync(join(legacyDirOnly, ".kimi", "credentials"), { recursive: true });
  assert.equal(readKimiAuth(legacyDirOnly).signedIn, false);

  const legacyMigrated = mkFixture(t);
  mkdirSync(join(legacyMigrated, ".kimi", "credentials"), { recursive: true });
  writeFileSync(join(legacyMigrated, ".kimi", ".migrated-to-kimi-code"), "1\n");
  writeFileSync(join(legacyMigrated, ".kimi", "credentials", "kimi-code.json"),
    JSON.stringify({ access_token: "old-expired", refresh_token: "old-ref" }));
  assert.equal(readKimiAuth(legacyMigrated).signedIn, false);

  const accessOnly = mkFixture(t);
  writeKimiCreds(accessOnly, { access_token: "live-access", refresh_token: "" });
  const accessAuth = readKimiAuth(accessOnly);
  assert.equal(accessAuth.signedIn, true);
  assert.equal(accessAuth.present, true);
  assert.equal(accessAuth.mode, "oauth");
  assert.equal(accessAuth.artifact, KIMI_CREDENTIAL_ARTIFACT);

  const refreshOnly = mkFixture(t);
  writeKimiCreds(refreshOnly, { access_token: "", refresh_token: "live-refresh", expires_at: 100 });
  const refreshAuth = readKimiAuth(refreshOnly);
  assert.equal(refreshAuth.signedIn, true);
  // #17509 — Trantor never refreshes, so an expiry is reported even beside a refresh token (100
  // epoch-seconds reads as 1970 in ms): providerStatus calls it expired without a network round trip.
  assert.equal(refreshAuth.expiresAt, 100_000);

  const filled = mkFixture(t);
  writeKimiCreds(filled, { access_token: "live-access", refresh_token: "live-refresh", expires_at: Math.floor(Date.now() / 1000) + 3600 });
  assert.equal(readKimiAuth(filled).signedIn, true);
  assert.ok(readKimiAuth(filled).expiresAt > Date.now());
});

// #17509 — the token's own exp is what the API enforces; an expires_at beside it is the fallback.
test("kimiAccessTokenExpiry: a JWT's exp wins, expires_at fills in for an opaque token, nothing says → null", () => {
  const jwt = (payload) => `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.y`;
  assert.equal(kimiTokenClaims(jwt({ iss: "kimi-auth", region: "overseas" })).iss, "kimi-auth");
  assert.equal(kimiTokenClaims("opaque-token"), null);
  assert.equal(kimiAccessTokenExpiry({ access_token: jwt({ exp: 1_800_000_000 }), expires_at: 1 }), 1_800_000_000_000);
  assert.equal(kimiAccessTokenExpiry({ access_token: "opaque", expires_at: 1_800_000_000 }), 1_800_000_000_000);
  assert.equal(kimiAccessTokenExpiry({ access_token: "opaque", expires_at: 1_800_000_000_000 }), 1_800_000_000_000);
  assert.equal(kimiAccessTokenExpiry({ access_token: "opaque" }), null);
});

// #17509 — Trantor must never pick a Kimi host on its own. Kimi Code's config names it; an explicit
// KIMI_CODE_BASE_URL overrides; there is no region table and no default.
test("readKimiHost: the managed provider in config.toml, then explicit env — never a region default", (t) => {
  const home = mkFixture(t);
  mkdirSync(join(home, ".kimi-code"), { recursive: true });
  // No config, no env → unknown. A region marker (the old third source) names no host either.
  assert.deepEqual(readKimiHost(home, {}), { baseUrl: null, oauthHost: null, source: null });
  writeFileSync(join(home, ".kimi-code", "region"), "global\n");
  assert.equal(readKimiHost(home, {}).baseUrl, null, "a region marker alone is not a host");

  // The Mac's shape (kimi 2.10): oauth_host lives in the provider's .oauth table.
  writeFileSync(join(home, ".kimi-code", "config.toml"), [
    'default_model = "kimi-code/k3.1-pro"',
    'telemetry = true',
    "",
    "[providers.\"managed:kimi-code\"]",
    'type = "kimi"',
    'base_url = "https://api.kimi.ai/coding/v1"',
    'api_key = "never-read"',
    "",
    "[providers.\"managed:kimi-code\".oauth]",
    'storage = "file"',
    'key = "oauth/kimi-code"',
    'oauth_host = "https://auth.kimi.ai"  # trailing comment',
    "",
    '[models."kimi-code/k3.1-pro"]',
    'provider = "managed:kimi-code"',
    'capabilities = [ "thinking", "image_in" ]',
    "",
  ].join("\n"));
  assert.deepEqual(readKimiHost(home, {}), { baseUrl: "https://api.kimi.ai/coding/v1", oauthHost: "https://auth.kimi.ai", source: "config" });
  // Explicit env outranks the file; a trailing slash is not part of the host.
  assert.deepEqual(readKimiHost(home, { KIMI_CODE_BASE_URL: "http://127.0.0.1:9/coding/v1/" }),
    { baseUrl: "http://127.0.0.1:9/coding/v1", oauthHost: null, source: "env" });
  // The oauth host env vars of the old refresher name no API host by themselves.
  assert.equal(readKimiHost(home, { KIMI_CODE_OAUTH_HOST: "https://auth.kimi.ai" }).baseUrl, "https://api.kimi.ai/coding/v1");

  // Another provider's base_url (a search service, an OpenAI-compatible endpoint) is never the Kimi host.
  writeFileSync(join(home, ".kimi-code", "config.toml"), [
    '[services.moonshot_search]', 'base_url = "https://api.kimi.com/coding/v1/search"', "",
    '[providers.openrouter]', 'base_url = "https://openrouter.ai/api/v1"', "",
  ].join("\n"));
  assert.equal(readKimiHost(home, {}).baseUrl, null);
  assert.equal(kimiManagedProvider('type = "kimi"'), null, "no providers table → no managed provider");
  assert.deepEqual(kimiManagedProvider("[providers.\"managed:kimi-code\"]\ntype = \"kimi\"\nbase_url = 42\n"), { name: "managed:kimi-code", base_url: null, oauth_host: null }, "a non-string base_url reads as none");
  // A malformed table header drops its keys into the root table: no managed provider, unknown — and
  // never a throw. The probe skips and says so.
  writeFileSync(join(home, ".kimi-code", "config.toml"), "[providers.\"managed:kimi-code\"\ntype = \"kimi\"\nbase_url = \"https://api.kimi.ai/coding/v1\"\n");
  assert.equal(readKimiHost(home, {}).baseUrl, null);
  assert.equal(readKimiHost(join(home, "no-such-home"), {}).baseUrl, null);
});

test("readKimiAuth: kimi 2.10 per-environment login file counts when kimi-code.json is empty", (t) => {
  // #15203: `kimi login` on kimi 2.10.0 wrote kimi-code-env-<hash>.json and left kimi-code.json empty.
  const home = mkFixture(t);
  writeKimiCreds(home, { access_token: "", refresh_token: "", expires_at: 0 });
  assert.equal(readKimiAuth(home).signedIn, false);
  const envFile = join(home, ".kimi-code", "credentials", "kimi-code-env-0e4f99c69cc27850.json");
  writeFileSync(envFile, JSON.stringify({ access_token: "env-access", refresh_token: "env-refresh", expires_at: 100 }));
  const auth = readKimiAuth(home);
  assert.equal(auth.signedIn, true);
  assert.equal(auth.path, envFile);
  assert.equal(auth.artifact, "~/.kimi-code/credentials/kimi-code-env-0e4f99c69cc27850.json");
  const unrelated = join(home, ".kimi-code", "credentials", "kimi-code-env-0e4f99c69cc27850.json.bak");
  writeFileSync(unrelated, JSON.stringify({ access_token: "stale" }));
  assert.equal(readKimiAuth(home).path, envFile);
});

test("kimiMachinesFromCapacity and kimiSignedOutMessage name only other OAuth-signed-in machines", () => {
  assert.equal(
    kimiSignedOutMessage(),
    "Kimi is signed out here; no other machine has reported Kimi signed in (no token in ~/.kimi-code/credentials/kimi-code.json) — run: kimi login",
  );
  const capacity = {
    budgets: {
      snapshots: [
        { machine: "remotehost", providers: [{ provider: "kimi", ok: true, via: "oauth" }] },
        { machine: "workstation-a", providers: [{ provider: "kimi", ok: false, via: "oauth" }] },
        { machine: "api-box", providers: [{ provider: "kimi", ok: true, via: "KIMI_API_KEY" }] },
        { machine: "build-box", providers: [{ provider: "kimi", ok: true, via: "oauth" }] },
      ],
      providers: [{ provider: "kimi", ok: false, machine: "workstation-a", via: "oauth" }],
    },
  };
  assert.deepEqual(
    kimiMachinesFromCapacity(capacity, { exclude: ["Workstation-A"] }),
    ["build-box", "remotehost"],
  );
  assert.equal(
    kimiSignedOutMessage({ machines: ["remotehost"] }),
    "Kimi is signed out here (signed in on remotehost; start a seat there: trantor up --machine remotehost kimi; no token in ~/.kimi-code/credentials/kimi-code.json) — run: kimi login",
  );
});

test("providerStatus with fixture capacity snapshot: one machine signed in, none signed in, hub unreachable", async (t) => {
  const bin = mkStubBin(mkFixture(t), { kimi: "#!/bin/sh\nexit 0\n" });
  const home = mkFixture(t);
  writeKimiCreds(home, { access_token: "", refresh_token: "", expires_at: 0 });
  mkdirSync(join(home, ".agent-bus"), { recursive: true });
  writeFileSync(join(home, ".agent-bus", "config.json"), JSON.stringify({ machineLabel: "workstation-a" }));

  const [oneSignedIn] = await providerStatus({
    home,
    env: { AGENT_BUS_DIR: join(home, ".agent-bus") },
    path: `${bin}:/usr/bin:/bin`,
    only: ["kimi"],
    fetchCapacity: async () => ({
      machines: [{ id: "linuxbox", maxSeats: 4, activeSeats: 1 }],
      budgets: {
        snapshots: [
          { machine: "workstation-a", providers: [{ provider: "kimi", ok: false, via: "oauth" }] },
          { machine: "linuxbox", providers: [{ provider: "kimi", ok: true, via: "oauth" }] },
        ],
      },
    }),
  });
  assert.equal(oneSignedIn.state, "not_logged_in");
  assert.match(oneSignedIn.reason, /signed in on linuxbox/);
  assert.match(oneSignedIn.reason, /trantor up --machine linuxbox kimi/);

  const [noneSignedIn] = await providerStatus({
    home,
    env: { AGENT_BUS_DIR: join(home, ".agent-bus") },
    path: `${bin}:/usr/bin:/bin`,
    only: ["kimi"],
    fetchCapacity: async () => ({
      machines: [{ id: "linuxbox", maxSeats: 4, activeSeats: 1 }],
      budgets: {
        snapshots: [
          { machine: "workstation-a", providers: [{ provider: "kimi", ok: false, via: "oauth" }] },
          { machine: "linuxbox", providers: [{ provider: "kimi", ok: false, via: "oauth" }] },
        ],
      },
    }),
  });
  assert.equal(noneSignedIn.state, "not_logged_in");
  assert.match(noneSignedIn.reason, /signed out here; no other machine has reported Kimi signed in/);
  assert.doesNotMatch(noneSignedIn.reason, /trantor up --machine/);

  const [hubUnreachable] = await providerStatus({
    home,
    env: { AGENT_BUS_DIR: join(home, ".agent-bus") },
    path: `${bin}:/usr/bin:/bin`,
    only: ["kimi"],
    fetchCapacity: async () => { throw new Error("ECONNREFUSED"); },
  });
  assert.equal(hubUnreachable.state, "not_logged_in");
  assert.match(hubUnreachable.reason, /signed out here; no other machine has reported Kimi signed in/);
  assert.doesNotMatch(hubUnreachable.reason, /trantor up --machine/);
});

test("providerStatus: empty token, legacy folder, and ambient KIMI_API_KEY all report Kimi signed out", async (t) => {
  const bin = mkStubBin(mkFixture(t), { kimi: "#!/bin/sh\nexit 0\n" });

  const emptyHome = mkFixture(t);
  writeKimiCreds(emptyHome, { access_token: "", refresh_token: "", expires_at: 0 });
  mkdirSync(join(emptyHome, ".kimi", "credentials"), { recursive: true });
  let probed = false;
  const [emptyRow] = await providerStatus({
    home: emptyHome,
    env: { KIMI_API_KEY: "fixture-scrooge-key" },
    path: `${bin}:/usr/bin:/bin`,
    only: ["kimi"],
    kimiMachines: ["remotehost"],
    probe: async () => { probed = true; return { provider: "kimi", ok: true }; },
  });
  assert.equal(emptyRow.state, "not_logged_in");
  assert.equal(emptyRow.auth.present, false);
  assert.equal(emptyRow.auth.artifact, KIMI_CREDENTIAL_ARTIFACT);
  assert.equal(emptyRow.reason, kimiSignedOutMessage({ machines: ["remotehost"] }));
  assert.equal(probed, false);

  const legacyHome = mkFixture(t);
  mkdirSync(join(legacyHome, ".kimi", "credentials"), { recursive: true });
  const [legacyRow] = await providerStatus({
    home: legacyHome,
    env: { KIMI_API_KEY: "fixture-scrooge-key" },
    path: `${bin}:/usr/bin:/bin`,
    only: ["kimi"],
    probe: async () => { probed = true; return { provider: "kimi", ok: true }; },
  });
  assert.equal(legacyRow.state, "not_logged_in");
  assert.equal(legacyRow.reason, kimiSignedOutMessage());
  assert.equal(probed, false);

  const filledHome = mkFixture(t);
  writeKimiCreds(filledHome, { access_token: "live-oauth", refresh_token: "live-refresh" });
  let seenProbeEnv = null;
  const [filledRow] = await providerStatus({
    home: filledHome,
    env: { KIMI_API_KEY: "fixture-scrooge-key" },
    path: `${bin}:/usr/bin:/bin`,
    only: ["kimi"],
    probe: async (_name, env) => {
      seenProbeEnv = env;
      return { provider: "kimi", ok: true, kind: "quota", remainingPct: 80, plan: "coding", detail: "80% left in 5h window", via: "oauth" };
    },
  });
  assert.equal(filledRow.state, "connected");
  assert.equal(filledRow.auth.present, true);
  assert.equal(filledRow.auth.mode, "oauth");
  assert.equal(seenProbeEnv.KIMI_API_KEY, "");
  assert.match(filledRow.reason, /signed in/);
});

test("fetchBalances: Kimi prefers OAuth over KIMI_API_KEY, refuses empty token file, and labels credential source", async (t) => {
  const seenAuth = [];
  let oauthPosts = 0;
  const api = http.createServer(async (req, res) => {
    if (req.url === "/api/oauth/token") {
      // #17509: a refresh endpoint still answered, to prove the adapter never asks.
      oauthPosts++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        access_token: "refreshed-tok",
        refresh_token: "rotated-refresh",
        expires_in: 900,
      }));
      return;
    }
    seenAuth.push(req.headers.authorization);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      user: { membership: { level: "LEVEL_CODING" } },
      limits: [{ window: { duration: 5, timeUnit: "hours" }, detail: { limit: 100, remaining: 60, resetTime: Date.now() + 3600e3 } }],
    }));
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.after(() => api.close());
  const base = `http://127.0.0.1:${api.address().port}`;

  const filledHome = mkFixture(t);
  writeKimiCreds(filledHome, { access_token: "oauth-wins-token", refresh_token: "ref", expires_at: Date.now() + 3600e3 });
  const [oauthRow] = await fetchBalances({ KIMI_API_KEY: "sk-api-should-lose", KIMI_CODE_BASE_URL: base }, { only: ["kimi"], home: filledHome });
  assert.equal(oauthRow.ok, true);
  assert.equal(oauthRow.via, "oauth");
  assert.equal(seenAuth.at(-1), "Bearer oauth-wins-token");
  assert.match(fmtBalance(oauthRow), /via oauth/);

  const emptyHome = mkFixture(t);
  writeKimiCreds(emptyHome, { access_token: "", refresh_token: "", expires_at: 0 });
  const callsBeforeEmpty = seenAuth.length;
  const [emptyRow] = await fetchBalances({ KIMI_API_KEY: "sk-scrooge-env", KIMI_CODE_BASE_URL: base }, { only: ["kimi"], home: emptyHome });
  assert.equal(emptyRow.ok, false);
  assert.equal(emptyRow.via, "oauth");
  assert.equal(seenAuth.length, callsBeforeEmpty);
  assert.equal(emptyRow.error, kimiSignedOutMessage());

  // #17509 — read-only: a refresh-only credential gives Trantor nothing to read with, and it must
  // not mint an access token to fix that. Kimi Code renews the login; the row says so.
  const refreshOnlyHome = mkFixture(t);
  writeKimiCreds(refreshOnlyHome, { access_token: "", refresh_token: "only-refresh", expires_at: 0 });
  const callsBeforeRefreshOnly = seenAuth.length;
  const [refreshOnlyRow] = await fetchBalances({ KIMI_CODE_BASE_URL: base, KIMI_CODE_OAUTH_HOST: base }, { only: ["kimi"], home: refreshOnlyHome });
  assert.equal(refreshOnlyRow.ok, false);
  assert.equal(refreshOnlyRow.via, "oauth");
  assert.equal(refreshOnlyRow.reason, "token_expired");
  assert.equal(refreshOnlyRow.error, KIMI_TOKEN_EXPIRED_MESSAGE);
  assert.equal(seenAuth.length, callsBeforeRefreshOnly);
  assert.equal(oauthPosts, 0, "no POST /api/oauth/token — Trantor never refreshes the Kimi login");
  assert.deepEqual(JSON.parse(readFileSync(join(refreshOnlyHome, ".kimi-code", "credentials", "kimi-code.json"), "utf8")),
    { access_token: "", refresh_token: "only-refresh", expires_at: 0 }, "the credential file is left exactly as Kimi Code wrote it");

  // A live login with no named host: no request, and the row says the host is unknown.
  const liveHome = mkFixture(t);
  writeKimiCreds(liveHome, { access_token: "live-but-hostless", refresh_token: "ref", expires_at: Date.now() + 3600e3 });
  const callsBeforeHostless = seenAuth.length;
  const [hostlessRow] = await fetchBalances({}, { only: ["kimi"], home: liveHome });
  assert.equal(hostlessRow.ok, false);
  assert.equal(hostlessRow.reason, "host_unknown");
  assert.equal(hostlessRow.error, KIMI_HOST_UNKNOWN_MESSAGE);
  assert.equal(seenAuth.length, callsBeforeHostless, "no host → no network call");
  assert.match(fmtBalance(hostlessRow), /Kimi Code: ⚠ Kimi host unknown/);

  const apiKeyOnlyHome = mkFixture(t);
  const [keyRow] = await fetchBalances({ KIMI_API_KEY: "sk-explicit-key", KIMI_CODE_BASE_URL: base }, { only: ["kimi"], home: apiKeyOnlyHome });
  assert.equal(keyRow.ok, true);
  assert.equal(keyRow.via, "KIMI_API_KEY");
  assert.equal(seenAuth.at(-1), "Bearer sk-explicit-key");
  assert.match(fmtBalance(keyRow), /via KIMI_API_KEY/);
});

test("CLI parity: doctor, provider status and trantor up kimi share one signed-out sentence naming the signed-in machine, then report signed in", async (t) => {
  const hubDir = mkFixture(t, "kimi-hub-");
  const hub = await startTestHub({ dir: hubDir, env: { RELAY_AUTH: "off" } });
  t.after(() => hub.stop());

  const now = Date.now();
  await fetch(`${hub.base}/balances`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      machine: "remotehost",
      ts: now - 1000,
      by: "remotehost:kimi-drill",
      profile: { kimi: { plan: "coding-plan", tier: "capped-sub" } },
      balances: [{ provider: "kimi", label: "Kimi Code", kind: "quota", via: "oauth", ok: true, remainingPct: 75 }],
    }),
  });
  await fetch(`${hub.base}/balances`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      machine: "workstation-a",
      ts: now,
      by: "workstation-a:kimi-drill",
      profile: { kimi: { plan: "coding-plan", tier: "capped-sub" } },
      balances: [{ provider: "kimi", label: "Kimi Code", kind: "quota", via: "oauth", ok: false, error: "signed out" }],
    }),
  });

  const kimiApi = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      user: { membership: { level: "LEVEL_CODING" } },
      limits: [{ window: { duration: 5, timeUnit: "hours" }, detail: { limit: 100, remaining: 90, resetTime: Date.now() + 3600e3 } }],
    }));
  });
  await new Promise((resolve) => kimiApi.listen(0, "127.0.0.1", resolve));
  t.after(() => kimiApi.close());
  const kimiBaseUrl = `http://127.0.0.1:${kimiApi.address().port}`;

  const home = mkFixture(t, "kimi-cli-home-");
  const repo = join(home, "repo");
  mkdirSync(repo, { recursive: true });
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "kimi-test@example.invalid"],
    ["config", "user.name", "Kimi Test"],
    ["commit", "--allow-empty", "-m", "init"],
  ]) {
    assert.equal(spawnSync("git", args, { cwd: repo, encoding: "utf8" }).status, 0);
  }
  mkdirSync(join(home, ".agent-bus"), { recursive: true });
  writeFileSync(join(home, ".agent-bus", "config.json"), JSON.stringify({ url: hub.base, machineLabel: "workstation-a" }));
  mkdirSync(join(home, ".token-scrooge"), { recursive: true });
  writeFileSync(join(home, ".token-scrooge", ".env"), "KIMI_API_KEY=sk-scrooge-ambient\n");
  mkdirSync(join(home, ".kimi", "credentials"), { recursive: true });
  writeFileSync(join(home, ".kimi", ".migrated-to-kimi-code"), "1\n");
  mkdirSync(join(home, ".kimi-code"), { recursive: true });
  writeFileSync(join(home, ".kimi-code", "mcp.json"), JSON.stringify({ mcpServers: { relay: { command: "node" } } }));
  writeKimiCreds(home, { access_token: "", refresh_token: "", expires_at: 0 });

  const tmuxLog = join(home, "tmux.log");
  const bin = mkStubBin(home, {
    kimi: "#!/bin/sh\nexit 0\n",
    osascript: "#!/bin/sh\nexit 0\n",
    tmux: `#!${process.execPath}
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(tmuxLog)}, args.join(" ") + "\\n");
if (args[0] === "has-session") process.exit(1);
if (args[0] === "display-message") { console.log("%1"); process.exit(0); }
if (args[0] === "send-keys") {
  const cmd = args[3] || "";
  const personaMatch = /CREW_PERSONA=([^\\s]+)/.exec(cmd);
  const persona = (personaMatch ? personaMatch[1] : "kimi").replace(/^['"]|['"]$/g, "");
  await fetch(${JSON.stringify(`${hub.base}/register`)}, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ session: persona + ":kimi-drill", project: "kimi-drill", kind: "agent", status: "idle" }),
  });
}
process.exit(0);
`,
  });

  const env = drillEnv({
    HOME: home,
    AGENT_BUS_DIR: join(home, ".agent-bus"),
    PATH: `${bin}:/usr/bin:/bin`,
    RELAY_PROJECT: "kimi-drill",
    RELAY_URL: hub.base,
    CREW_MUX: "tmux",
    CREW_NO_PROC_KILL: "1",
    TRANTOR_NO_KEYCHAIN: "1",
    TRANTOR_SECRETS_BACKEND: "none",
    KIMI_CODE_BASE_URL: kimiBaseUrl,
  });
  for (const key of Object.keys(env)) {
    if (key.endsWith("_API_KEY") || key.endsWith("_TOKEN")) delete env[key];
  }

  const expectedSignedOut = kimiSignedOutMessage({ machines: ["remotehost"] });

  const docOut = await runAsync("bin/doctor.mjs", ["--json"], env, repo);
  const docReport = JSON.parse(docOut.stdout);
  const docCrewAuthIssue = docReport.issues.find((e) => String(e.section).startsWith("crew") && e.message.startsWith("kimi: Kimi is"));
  const docProvIssue = docReport.issues.find((e) => e.section === "providers" && e.message.startsWith("kimi:"));
  assert.ok(docCrewAuthIssue, `doctor crew section should warn for signed-out kimi: ${JSON.stringify(docReport.issues)}`);
  assert.equal(docCrewAuthIssue.message, `kimi: ${expectedSignedOut}`);
  assert.equal(docReport.ok.some((e) => String(e.section).startsWith("crew") && e.message.startsWith("kimi: signed in")), false);
  assert.ok(docProvIssue, `doctor providers section should warn for signed-out kimi: ${JSON.stringify(docReport.issues)}`);
  assert.equal(docProvIssue.message, `kimi: not_logged_in — ${expectedSignedOut}`);

  const provOut = await runAsync("bin/provider.mjs", ["status", "--json"], env, repo);
  assert.equal(provOut.status, 0, provOut.stderr);
  const provKimi = JSON.parse(provOut.stdout).find((r) => r.provider === "kimi");
  assert.equal(provKimi.state, "not_logged_in");
  assert.equal(provKimi.reason, expectedSignedOut);

  const upOut = await runAsync("bin/crew.mjs", ["up", "kimi", "--json"], env, repo);
  assert.equal(upOut.status, 1, upOut.stdout + upOut.stderr);
  const upResult = JSON.parse(upOut.stdout);
  assert.equal(upResult.ok, false);
  assert.equal(upResult.reason, expectedSignedOut);

  const upHuman = await runAsync("bin/crew.mjs", ["up", "kimi"], env, repo);
  assert.equal(upHuman.status, 1);
  assert.equal(upHuman.stderr.trim(), expectedSignedOut);
  assert.equal(existsSync(tmuxLog), false);

  const provHuman = await runAsync("bin/provider.mjs", ["status"], env, repo);
  assert.equal(provHuman.status, 0);
  assert.ok(provHuman.stdout.includes(expectedSignedOut), provHuman.stdout);

  const docHuman = await runAsync("bin/doctor.mjs", [], env, repo);
  assert.ok(docHuman.stdout.includes(expectedSignedOut), docHuman.stdout);
  assert.ok(docHuman.stdout.includes("kimi: wired to the bus"), docHuman.stdout);

  const legacyHome = mkFixture(t, "kimi-legacy-home-");
  mkdirSync(join(legacyHome, ".kimi", "credentials"), { recursive: true });
  mkdirSync(join(legacyHome, ".agent-bus"), { recursive: true });
  writeFileSync(join(legacyHome, ".agent-bus", "config.json"), JSON.stringify({ url: hub.base, machineLabel: "workstation-a" }));
  const legacyEnv = { ...env, HOME: legacyHome, AGENT_BUS_DIR: join(legacyHome, ".agent-bus") };
  const legacyDoc = JSON.parse((await runAsync("bin/doctor.mjs", ["--json"], legacyEnv, repo)).stdout);
  const legacyProv = JSON.parse((await runAsync("bin/provider.mjs", ["status", "--json"], legacyEnv, repo)).stdout).find((r) => r.provider === "kimi");
  const legacyUp = JSON.parse((await runAsync("bin/crew.mjs", ["up", "kimi", "--json"], legacyEnv, repo)).stdout);
  assert.equal(legacyDoc.issues.find((e) => String(e.section).startsWith("crew") && e.message.startsWith("kimi: Kimi is"))?.message, `kimi: ${expectedSignedOut}`);
  assert.equal(legacyProv.state, "not_logged_in");
  assert.equal(legacyProv.reason, expectedSignedOut);
  assert.equal(legacyUp.ok, false);
  assert.equal(legacyUp.reason, expectedSignedOut);

  writeKimiCreds(home, { access_token: "real-signed-in-token", refresh_token: "real-refresh", expires_at: Math.floor(Date.now() / 1000) + 3600 });

  const docIn = JSON.parse((await runAsync("bin/doctor.mjs", ["--json"], env, repo)).stdout);
  const docCrewOk = docIn.ok.find((e) => String(e.section).startsWith("crew") && e.message.startsWith("kimi: signed in"));
  const docProvOk = docIn.ok.find((e) => e.section === "providers" && e.message.startsWith("kimi: connected — signed in"));
  assert.ok(docCrewOk, `doctor crew should say kimi signed in: ${JSON.stringify(docIn.ok)}`);
  assert.ok(docProvOk, `doctor providers should say kimi connected — signed in: ${JSON.stringify(docIn.ok)}`);

  const provIn = JSON.parse((await runAsync("bin/provider.mjs", ["status", "--json"], env, repo)).stdout).find((r) => r.provider === "kimi");
  assert.equal(provIn.state, "connected");
  assert.match(provIn.reason, /^signed in · /);

  const upIn = await runAsync("bin/crew.mjs", ["up", "kimi", "--json"], env, repo);
  assert.equal(upIn.status, 0, upIn.stderr + upIn.stdout);
  assert.equal(JSON.parse(upIn.stdout).ok, true);
  assert.match(upIn.stderr, /kimi: signed in/);
});
