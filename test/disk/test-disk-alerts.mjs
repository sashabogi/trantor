import { test } from "node:test";
import assert from "node:assert/strict";
import { diskNotices, deliverNotices, recipients } from "../../lib/disk-alerts.mjs";
import { DAY } from "../../lib/disk.mjs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { drillEnv } from "../drill-env.mjs";
import { generate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const GB = 1024 ** 3;
const now = Date.now();
const report = (hours, free, change) => ({
  generated: new Date(now + hours * DAY / 24).toISOString(), totalBytes: 500 * GB, freeBytes: free * GB,
  folders: [{ owner: "demo", path: "/builds", bytes: (10 + change) * GB }, { owner: "seat:demo", path: "/cache", bytes: (1 + 20 * hours / 24) * GB }],
});
const peers = [
  { project: "demo", session: "owner:demo", online: true, kind: "orch" },
  { project: "demo", session: "seat:demo", online: true, kind: "agent" },
  { project: "demo", session: "offline:demo", online: false, kind: "orch" },
  { project: "example", session: "owner:example", online: true, kind: "orch" },
];

test("daily owner thresholds and urgent top growers use measured deltas", () => {
  const first = diskNotices(report(0, 100, 0), []);
  assert.equal(first.lines.length, 1);
  assert.match(first.lines[0].text, /baseline pending/);
  const next = diskNotices(report(24, 49, 21), [], first.next);
  assert.equal(next.lines.filter(row => row.owner).length, 1);
  const urgent = next.lines.find(row => row.urgent);
  assert.match(urgent.text, /Top growers.*builds.*21.0 GB\/day/);
  assert.deepEqual(recipients(urgent, peers), [peers[0], peers[3]]);
  assert.equal(next.lines.filter(row => row.warning).length, 1, "9.8% free also earns its episode warning");
  assert.deepEqual(recipients(next.lines.at(-1), peers), [peers[0]]);
  assert.deepEqual(recipients({ owner: "seat:demo" }, peers), [peers[1]]);
  assert.deepEqual(diskNotices(report(25, 30, 22), [], next.next).lines, []);
});

test("first low reading alerts without inventing growth, desktop failures do not suppress bus delivery", async () => {
  const { lines } = diskNotices(report(0, 40, 0), []);
  const alarmLine = lines.find(row => row.urgent);
  assert.match(alarmLine.text, /Largest folders/);
  const sent = [], logs = [];
  await deliverNotices([alarmLine], {
    hubs: ["fixture"], signers: [{ name: "enrolled" }], notify() { throw new Error("no display"); }, log: line => logs.push(line),
    request: async (url, options) => {
      if (url.endsWith("/peers")) return { ok: true, json: async () => ({ peers }) };
      if (url.endsWith("/overseer/status")) return { ok: true, json: async () => ({ dutySession: "" }) };
      sent.push(options.payload);
      return { ok: true };
    },
  });
  assert.ok(logs.includes("no display"));
  assert.deepEqual(sent.map(row => row.to), ["owner:demo", "owner:example"]);
  assert.ok(sent.every(row => row.kind === "alert"));
});

// #16597: the job signed with a key of its own that no hub had enrolled, so every hub answered 401.
async function machine(t, { owner = true, duty = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), "disk-bus-")), bus = join(home, ".agent-bus");
  mkdirSync(join(bus, "keys"), { recursive: true });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const key = (name, kind) => ({ name, kind, createdAt: 1, ...generate() });
  const keep = id => writeFileSync(join(bus, "keys", id.name.replace(/[^A-Za-z0-9._-]/g, "_") + ".json"), JSON.stringify(id), { mode: 0o600 });
  const lead = key("mac:demo", "agent"), boss = key("operator", "human"), seat = key("claude:trantor-duty", "agent");
  const policy = join(home, "policy.json");
  writeFileSync(policy, JSON.stringify({ projects: { demo: { enabled: true, hub: "http://127.0.0.1", mode: "ask", concurrency: 1,
    hosts: [lead, key("mini:demo", "agent")].map(({ name, pubkey }) => ({ machine: name.split(":")[0], session: name, pubkey, checkout: home, agent: "claude" })) } } }));
  const hub = await startTestHub({ env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", TRANTOR_ORCHESTRATION_FILE: policy } });
  t.after(() => hub.stop());
  const call = async (id, method, path, payload) => {
    const body = payload && JSON.stringify(payload);
    const res = await fetch(hub.base + path, { method, body, headers: { "content-type": "application/json", ...signRequest(id, { method, path, body }) } });
    return res.json();
  };
  const everywhere = [{ project: "*", role: "owner" }];
  const first = await call(boss, "POST", "/enroll", { name: boss.name, kind: "human", scopes: everywhere });
  assert.ok(first.ok ?? first.identity, JSON.stringify(first));
  for (const [id, project] of [[lead, "demo"], [seat, "*"]]) {
    const { token } = await call(boss, "POST", "/invite", { name: id.name, kind: "agent", scopes: [{ project, role: "write" }] });
    const enrolled = await call(id, "POST", "/enroll", { token, name: id.name, kind: "agent" });
    assert.ok(enrolled.ok, JSON.stringify(enrolled));
  }
  assert.equal((await call(boss, "POST", "/overseer/duty", { session: seat.name })).dutySession, seat.name);
  await call(lead, "POST", "/register", { session: lead.name, project: "demo", kind: "orch" });
  if (owner) keep(boss);
  if (duty) keep(seat);
  writeFileSync(join(bus, "config.json"), JSON.stringify({ url: hub.base, hubs: { trantor: hub.base }, ...(owner && { ownerIdentity: boss.name }) }));
  const run = () => spawnSync(process.execPath, ["--input-type=module", "-e",
    `const { reportScheduledDisk } = await import(${JSON.stringify(resolve("lib/disk-alerts.mjs"))});
     await reportScheduledDisk({ generated: new Date().toISOString(), totalBytes: 9e11, freeBytes: 2e11, folders: [], kept: [], plan: [] }, []);`],
  { cwd: "/", encoding: "utf8", timeout: 60_000, env: drillEnv({ HOME: home, AGENT_BUS_DIR: bus, PATH: process.env.PATH, TRANTOR_NO_KEYCHAIN: "1" }) });
  const mail = async () => (await call(lead, "GET", "/inbox?session=mac%3Ademo&since=0&peek=1")).messages.filter(m => m.kind === "disk");
  return { run, mail };
}

test("the job's report reaches the lead, signed by the duty seat's key", async t => {
  const { run, mail } = await machine(t);
  const { status, stderr } = run();
  assert.equal(status, 0, stderr);
  assert.doesNotMatch(stderr, /refused|Nobody/);
  const [message, ...more] = await mail();
  assert.equal(more.length, 0);
  assert.equal(message.from, "claude:trantor-duty");
  assert.match(message.text, /^Automatic message of the disk job on /);
});

test("a machine without a key the hub knows says that nobody hears it", async t => {
  const { run, mail } = await machine(t, { owner: false, duty: false });
  const { status, stderr } = run();
  assert.equal(status, 0, stderr);
  assert.match(stderr, /Nobody on the bus hears the disk warnings of this machine/);
  assert.equal((await mail()).length, 0);
});

test("percent warnings reach the Inbox once per episode, naming the three biggest owners", async () => {
  const at = (freeGb, extra = {}) => ({
    generated: new Date(now).toISOString(), totalBytes: 500 * GB, freeBytes: freeGb * GB,
    folders: [
      { owner: "codex-live:demo", path: "/wt/live/.agent-bus-out", bytes: 22 * GB },
      { owner: "codex-world:demo", path: "/wt/world/.agent-bus-out", bytes: 21 * GB },
      { owner: "trantor", path: "/sims", bytes: 113 * GB },
      { owner: "small:demo", path: "/small", bytes: 1 * GB },
    ],
    ...extra,
  });
  const warnings = state => diskNotices(at(70), [], state).lines.filter(l => l.warning);
  // 14% free: one warning, three owners by size, then silence while the episode lasts.
  const first = warnings({});
  assert.equal(first.lines?.length ?? first.length, 1);
  const line = (first.lines ?? first)[0];
  assert.match(line.text, /Disk space warning: 14\.0% free \(70\.0 GB of 500\.0 GB\)/);
  assert.match(line.text, /Biggest owners — trantor 113\.0 GB, codex-live:demo 22\.0 GB, codex-world:demo 21\.0 GB/);
  const after15 = diskNotices(at(70), [], diskNotices(at(70), [], {}).next);
  assert.equal(after15.lines.filter(l => l.warning).length, 0, "one warning per episode");
  // The episode ends above 15%: falling back below warns again.
  const recovered = diskNotices(at(100), [], after15.next);
  assert.equal(recovered.next.warn15, 0);
  const again = diskNotices(at(74), [], recovered.next);
  assert.equal(again.lines.filter(l => l.warning).length, 1, "a new episode warns again");
  // At 9% the 10% warning fires with the refusal sentence; the absolute alarm stands apart.
  const ten = diskNotices(at(45), [], again.next);
  const tenWarnings = ten.lines.filter(l => l.warning);
  assert.equal(tenWarnings.length, 1);
  assert.match(tenWarnings[0].text, /9\.0% free/);
  assert.match(tenWarnings[0].text, /Under 5% free, trantor run and simulator starts refuse\./);
  assert.equal(ten.lines.filter(l => l.urgent).length, 1, "the absolute alarm still stands apart");
  // And a second look in the same episode stays silent.
  assert.equal(diskNotices(at(44), [], ten.next).lines.filter(l => l.warning).length, 0);
});
