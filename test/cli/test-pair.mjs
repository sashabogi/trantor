#!/usr/bin/env node
// test/cli/test-pair.mjs — `trantor pair` (#12115): the owner identity mints a phone-pairing
// invite on an enforce hub, the link parses to hub+token, and the token enrolls a fresh key.
// Isolated: random port, TMP HOME — never :4477 or the real ~/.agent-bus.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generate, loadOrCreate, signRequest } from "../../lib/identity.mjs";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const CLI = join(ROOT, "bin", "cli.mjs");
let pass = 0, fail = 0;
const ok = (n, c, e = "") => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}${e ? " — " + e : ""}`); } };

async function sFetch(id, method, path, bodyObj) {
  const body = bodyObj === undefined ? undefined : JSON.stringify(bodyObj);
  const hdrs = signRequest(id, { method, path, body: body });
  const r = await fetch(HUB.base + path, { method, headers: { "content-type": "application/json", ...hdrs }, body });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

// `trantor pair` as a child process: RELAY_URL pins the test hub, HOME/AGENT_BUS_DIR pin the keys.
function runPair(extraArgs, home, identity = "admin") {
  return spawnSync(process.execPath, [CLI, "pair", ...extraArgs], {
    encoding: "utf8",
    cwd: ROOT,
    env: drillEnv({ HOME: home, RELAY_URL: HUB.base, TRANTOR_NO_UPDATE_CHECK: "1", TRANTOR_IDENTITY: identity, RELAY_OWNER_IDENTITY: "", TRANTOR_IDENTITY_KEYCHAIN: join(home, "isolated.keychain"), TRANTOR_NO_KEYCHAIN: "1" }),
    timeout: 30000,
  });
}
const tmp = mkdtempSync(join(tmpdir(), "trantor-pair-"));
let HUB = null;
const phoneHub = "http://100.64.0.10:4477";

try {
  console.log("\n# test-pair — trantor pair (isolated, no :4477)");
  HUB = await startTestHub({ env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", RELAY_PUBLIC_URL: phoneHub } });

  // The CLI signs as the operator's owner identity (TRANTOR_IDENTITY, here "admin"). Mint it in the test HOME
  // and TOFU-enroll it with a wildcard owner scope so /invite answers.
  process.env.AGENT_BUS_DIR = join(tmp, ".agent-bus");
  const admin = loadOrCreate("admin", "human");
  delete process.env.AGENT_BUS_DIR;
  ok("admin identity minted in test HOME", !!admin?.privkey);
  const enroll = await sFetch(admin, "POST", "/enroll", { name: "admin", kind: "human", scopes: [{ project: "*", role: "owner" }] });
  ok("admin TOFU-enrolled with owner scope", enroll.status < 400, `status ${enroll.status} ${JSON.stringify(enroll.json)}`);

  console.log("\n[1] pair --json --role owner mints an enrollable link:");
  {
    const r = runPair(["--json", "--role", "owner"], tmp);
    ok("pair exits 0", r.status === 0, `exit ${r.status} out=${r.stdout.slice(0, 200)} err=${r.stderr.slice(0, 200)}`);
    let j = null;
    try { j = JSON.parse(r.stdout); } catch {}
    ok("stdout is {link, token, hub, expiresAt} JSON", !!j && /^trantor:\/\//.test(j.link || "") && /^[0-9a-f]{64}$/.test(j.token || "") && j.hub === phoneHub && Number.isFinite(j.expiresAt),
      JSON.stringify(j || r.stdout).slice(0, 200));
    const m = j && /^trantor:\/\/enroll\?hub=([^&]+)&token=([0-9a-f]{64})$/.exec(j.link);
    ok("link parses: trantor://enroll?hub=<enc>&token=<64hex>", !!m, j?.link || "(no link)");
    ok("link hub round-trips the test hub", !!m && decodeURIComponent(m[1]) === phoneHub, m && decodeURIComponent(m[1]));
    ok("hub reports the configured phone address", j.hubPublic === true, JSON.stringify(j.hubPublic));
    ok("expiresAt ~10 minutes out", !!j && j.expiresAt > Date.now() + 570000 && j.expiresAt < Date.now() + 630000,
      j && `${Math.round((j.expiresAt - Date.now()) / 1000)}s`);

    if (m) {
      const phone = generate();
      const use1 = await sFetch(phone, "POST", "/enroll", { token: j.token, name: "phone", kind: "human" });
      ok("token enrolls a fresh key 2xx", use1.status < 400, `status ${use1.status} ${JSON.stringify(use1.json)}`);
      ok("enrolled with the invited scope (* owner)", JSON.stringify(use1.json.scopes || []) === JSON.stringify([{ project: "*", role: "owner" }]),
        JSON.stringify(use1.json.scopes || []));
      const reuse = await sFetch(generate(), "POST", "/enroll", { token: j.token, name: "reuse", kind: "human" });
      ok("token is single-use (second enroll 403)", reuse.status === 403, `got ${reuse.status}`);
    }
  }

  console.log("\n[2] human output carries the link and the expiry:");
  {
    const r = runPair(["--role", "owner"], tmp);
    ok("pair (human mode) exits 0", r.status === 0, `exit ${r.status} err=${r.stderr.slice(0, 200)}`);
    ok("prints a trantor://enroll link", /trantor:\/\/enroll\?hub=[^&]+&token=[0-9a-f]{64}/.test(r.stdout), r.stdout.slice(0, 200));
    ok("says how long it lives", /Expires in \d+ minutes?/.test(r.stdout), r.stdout.slice(0, 200));
    ok("says which hub the link carries", /Hub in the link: /.test(r.stdout) && /public — the phone needs no Tailscale/.test(r.stdout), r.stdout.slice(0, 300));
  }

  console.log("\n[3] the default pairs the phone as an approver, never owner (#12113):");
  {
    const r = runPair(["--json"], tmp);
    ok("default pair exits 0", r.status === 0, `exit ${r.status} err=${r.stderr.slice(0, 200)}`);
    let j = null;
    try { j = JSON.parse(r.stdout); } catch {}
    const phone = generate();
    const use = j?.token ? await sFetch(phone, "POST", "/enroll", { token: j.token, name: "phone-approver", kind: "human" }) : { status: 0, json: {} };
    const scopes = use.json?.scopes || [];
    ok("the enrolled phone holds *:approver and nothing more", use.status < 400 && scopes.length === 1 && scopes[0].project === "*" && scopes[0].role === "approver",
      `status ${use.status} ${JSON.stringify(scopes)}`);
  }

  console.log("\n[3b] --help prints usage and mints nothing:");
  {
    const r = runPair(["--help"], tmp);
    ok("--help exits 0 with usage", r.status === 0 && /usage: trantor pair/.test(r.stdout), r.stdout.slice(0, 120));
    ok("--help prints no link", !/trantor:\/\/enroll/.test(r.stdout + r.stderr));
  }

  console.log("\n[4] hub down → clear error, not a stack:");
  {
    const dead = { base: "http://127.0.0.1:1" };
    const saved = HUB; HUB = dead;
    const r = runPair(["--json", "--role", "owner"], tmp);
    HUB = saved;
    ok("unreachable hub exits 1", r.status === 1, `exit ${r.status}`);
    ok("unreachable hub error is readable", /fetch failed/.test(r.stdout), r.stdout.slice(0, 200));
  }

  console.log("\n[5] RELAY_PUBLIC_URL set → the link hands out the public hub (#12153):");
  {
    const pub = "https://hub.example/";
    await HUB.stop();
    HUB = await startTestHub({ env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", RELAY_PUBLIC_URL: pub } });
    const health = await fetch(HUB.base + "/health").then((r) => r.json());
    ok("/health reports the publicUrl, trailing slash trimmed", health.publicUrl === pub.replace(/\/+$/, ""), JSON.stringify(health.publicUrl));
    // A fresh hub knows no keys — the admin TOFU-enrolls here too.
    const enroll2 = await sFetch(admin, "POST", "/enroll", { name: "admin", kind: "human", scopes: [{ project: "*", role: "owner" }] });
    ok("admin TOFU-enrolled on the public-URL hub", enroll2.status < 400, `status ${enroll2.status}`);

    const r = runPair(["--json", "--role", "owner"], tmp);
    let j = null;
    try { j = JSON.parse(r.stdout); } catch {}
    const m = j && /^trantor:\/\/enroll\?hub=([^&]+)&token=([0-9a-f]{64})$/.exec(j.link);
    ok("pair --json hands out the public hub", r.status === 0 && j?.hub === pub.replace(/\/+$/, "") && j.hubPublic === true,
      JSON.stringify(j || r.stdout).slice(0, 200));
    ok("the link itself carries the public hub", !!m && decodeURIComponent(m[1]) === pub.replace(/\/+$/, ""), m && decodeURIComponent(m[1]));

    const rt = runPair(["--json", "--role", "owner", "--tailnet"], tmp);
    let jt = null;
    try { jt = JSON.parse(rt.stdout); } catch {}
    ok("--tailnet refuses a loopback hub before minting", rt.status === 1 && /cannot reach/.test(jt?.error || "") && !jt?.token,
      JSON.stringify(jt || rt.stdout).slice(0, 200));

    // Owner routes never answer in public: the mint still POSTs /invite to the tailnet hub, and
    // the single-use token enrolls there — the phone just learns the public address from the link.
    if (j?.token) {
      const phone = generate();
      const use = await sFetch(phone, "POST", "/enroll", { token: j.token, name: "phone-public", kind: "human" });
      ok("the public-hub link's token still enrolls on the tailnet hub", use.status < 400, `status ${use.status}`);
    }
  }

  console.log("\n[6] discover the existing operator key and bootstrap a fresh Mac:");
  {
    const operatorHome = join(tmp, "operator");
    process.env.AGENT_BUS_DIR = join(operatorHome, ".agent-bus");
    const operator = loadOrCreate("owner@laptop", "human");
    delete process.env.AGENT_BUS_DIR;
    const invited = await sFetch(admin, "POST", "/invite", { scopes: [{ project: "*", role: "owner" }], kind: "human", name: operator.name });
    const enrolled = await sFetch(operator, "POST", "/enroll", { name: operator.name, kind: "human", token: invited.json.token });
    ok("existing operator enrolled on remotehost fixture", enrolled.status === 200);
    const r = runPair(["--json"], operatorHome, "");
    const result = JSON.parse(r.stdout);
    ok("discovers owner@laptop with no identity override and keeps remotehost link", r.status === 0 && result.hub === "https://hub.example", r.stdout + r.stderr);
    const invite = spawnSync(process.execPath, [CLI, "invite", "--name", "phone", "--scope", "*:approver"], {
      cwd: ROOT, encoding: "utf8", timeout: 30000,
      env: drillEnv({ HOME: operatorHome, RELAY_URL: HUB.base, TRANTOR_IDENTITY: "", RELAY_OWNER_IDENTITY: "", TRANTOR_NO_KEYCHAIN: "1", TRANTOR_IDENTITY_KEYCHAIN: join(operatorHome, "isolated.keychain") }),
    });
    ok("invite uses the same discovered operator and target hub", invite.status === 0 && /Invite token: [0-9a-f]{64}/.test(invite.stdout), invite.stdout + invite.stderr);

    await HUB.stop();
    HUB = await startTestHub({ env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", RELAY_PUBLIC_URL: phoneHub } });
    const freshHome = join(tmp, "fresh");
    mkdirSync(freshHome, { recursive: true });
    const fresh = runPair(["--json"], freshHome, "");
    const fj = JSON.parse(fresh.stdout);
    ok("fresh home creates and enrolls a local owner without a Keychain error", fresh.status === 0 && !!fj.token, fresh.stdout + fresh.stderr);
    ok("fresh home reuses its persisted owner", runPair(["--json"], freshHome, "").status === 0);
    const cfgHome = join(tmp, "configured");
    mkdirSync(join(cfgHome, ".agent-bus"), { recursive: true });
    writeFileSync(join(cfgHome, ".agent-bus", "config.json"), JSON.stringify({ ownerIdentity: "missing-owner" }));
    const missing = runPair(["--json"], cfgHome, "");
    ok("missing configured key gets an identity-specific explanation", missing.status === 1 && /missing-owner.*unavailable/.test(missing.stdout), missing.stdout);

    await HUB.stop();
    HUB = await startTestHub({ env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });
    const local = runPair(["--json"], join(tmp, "no-identity"), "");
    const lj = JSON.parse(local.stdout);
    ok("loopback fresh home explains phone reachability before touching keys", local.status === 1 && /cannot reach.*127\.0\.0\.1/.test(lj.error) && /Tailscale.*public hub URL/.test(lj.error) && !lj.token, local.stdout);
  }

  console.log(`\ntest-pair: ${pass} passed, ${fail} failed`);
} catch (e) {
  console.error(`harness error: ${e.stack || e}`);
  fail++;
} finally {
  if (HUB) { try { await HUB.stop(); } catch {} }
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}
process.exit(fail ? 1 : 0);
