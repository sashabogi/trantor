import { checkMachinePrefix } from './machine-prefix-fixture.mjs';
import { inventory } from "./machine-check-fixture.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { addMachine, removeMachine, tailnetDevices, knownMachines, probeMachine, refreshVersions, freshHealth, remoteUpCommand, VERSIONS_FRESH_MS, VERSIONS_RETRY_MS } from "../../lib/machines.mjs";
import { placementMachines } from "../../lib/machine-placement.mjs";
import { takeMachine, upElsewhere, remoteOccupied } from "../../bin/crew/remote-up.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { drillEnv } from "../drill-env.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const out = join(root, ".agent-bus-out");
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "machine-setup-"));
const path = join(dir, "config.json");
const snapshot = { machine: "Office-Mac-Studio", health: { machine: "Office-Mac-Studio", cpuPct: 2, memUsed: 100, memTotal: 1000 } };
const output = `v22.1.0\n0.18.175\nherdr 1.0\n${JSON.stringify(snapshot)}`;
const sshCalls = [];
const run = (command, args) => {
  sshCalls.push([command, args]);
  if (args.includes("-G")) return "user julian\nport 22";
  return args.at(-1).includes("capture os") ? inventory({ herdr: ["herdr 1.0"] }, snapshot) : output;
};
let checks = 0;
function check(name, fn) { fn(); checks++; console.log(`ok ${checks} - ${name}`); }
let hub;
try {
  // The setup scripts refuse root, so this one needs an ordinary account.
  if (process.getuid?.() === 0) console.log("skipped as root - isolated login shell and npm prefix regression");
  else {
    checks += await checkMachinePrefix(dir);
    console.log(`ok ${checks} - isolated login shell and npm prefix regression`);
  }
  writeFileSync(path, JSON.stringify({ url: "https://hub.example", hubs: { trantor: "https://hub.example" }, unrelated: { keep: true } }));
  const entry = addMachine({ name: "Julian's Mac Studio", ssh: "julian@office-mac", device: "node-1" }, { path, run });
  check("operator name is separate from stable routing identity", () => {
    assert.equal(entry.label, snapshot.machine);
    assert.equal(entry.name, "Julian's Mac Studio");
    assert.equal(knownMachines(JSON.parse(readFileSync(path))).at(0).name, entry.name);
    assert.equal(JSON.parse(readFileSync(path)).unrelated.keep, true);
    assert.equal(sshCalls[0][0], "ssh");
    assert(sshCalls[1][1].includes("BatchMode=yes"));
    assert.match(sshCalls[1][1].at(-1), /trantor --version/);
    assert.match(sshCalls[1][1].at(-1), /herdr --version/);
  });
  const before = readFileSync(path, "utf8");
  check("failed SSH and malformed probes never change configuration", () => {
    assert.throws(() => addMachine({ name: "Offline", ssh: "offline" }, { path, run: () => { throw new Error("unreachable"); } }), /Cannot reach SSH/);
    assert.throws(() => addMachine({ name: "Wrong", ssh: "device" }, { path, run: () => "not JSON" }));
    assert.equal(readFileSync(path, "utf8"), before);
  });
  check("duplicate identity cannot silently rename running seats", () => {
    assert.throws(() => addMachine({ name: "Different name", ssh: "office-mac" }, { path, run }), /already added/);
    assert.equal(readFileSync(path, "utf8"), before);
  });
  check("SSH shell and option injection rejected before spawn", () => {
    for (const ssh of ["-oProxyCommand=touch", "x;touch /tmp/no", "u@host extra", "$(touch x)"]) assert.throws(() => probeMachine(ssh, () => assert.fail("must not spawn")), /SSH destination/);
  });
  check("tailnet lists peer devices, preserves offline status and excludes self", () => {
    const devices = tailnetDevices((command, args) => {
      assert.equal(command, "tailscale"); assert.deepEqual(args, ["status", "--json"]);
      return JSON.stringify({ BackendState: "Running", Self: { ID: "self" }, Peer: { a: { ID: "a", HostName: "office", DNSName: "office.tail.test.", TailscaleIPs: ["fd7a::1", "100.64.0.45"], Online: true, OS: "macOS" }, b: { ID: "b", HostName: "laptop", TailscaleIPs: ["100.64.1.2"], Online: false } } });
    }, { sshConfig: join(dir, "no-ssh-config") });
    assert.equal(devices.length, 2); assert.equal(devices[0].ssh, "100.64.0.45"); assert.equal(devices[0].dns, "office.tail.test"); assert.equal(devices[1].online, false);
    assert.throws(() => tailnetDevices(() => '{"BackendState":"Stopped"}'), /Connect Tailscale/);
  });
  check("SSH failures explain DNS, port 22 and authentication recovery", () => {
    for (const [detail, advice] of [
      ["ssh: Could not resolve hostname studio: nodename nor servname provided", /tailnet route/],
      ["connect to host 100.64.0.45 port 22: Connection refused", /System Settings > General > Sharing > Remote Login/],
      ["connect to host 100.64.0.45 port 22: Operation timed out", /enable Tailscale SSH/],
      ["Permission denied (publickey)", /set up an SSH key/],
    ]) {
      let attempts = 0;
      assert.throws(() => addMachine({ name: "Broken", ssh: "studio" }, { path, sshConfig: join(dir, "no-ssh-config"), run: (_command, args) => { if (!args.includes("-G")) attempts++; throw new Error(detail); } }), advice);
      assert.equal(attempts, 1);
      assert.equal(readFileSync(path, "utf8"), before);
    }
  });
  check("tool checks follow SSH access and explain each missing installation", () => {
    for (const [tool, advice] of [["node", /Install Node.js/], ["trantor", /Install the Trantor CLI/], ["herdr", /Install herdr/]]) {
      let attempts = 0;
      assert.throws(() => probeMachine("studio", (_command, args) => {
        if (args.includes("-G")) return "user fixture\nport 22";
        attempts++;
        assert.match(args.at(-1), new RegExp(`capture ${tool} ${tool} --version`));
        return inventory({ [tool]: ["", 127] }, snapshot);
      }), advice);
      assert.equal(attempts, 1);
    }
  });
  const blank = (checkedAt = Date.now() - 2 * VERSIONS_RETRY_MS) => ({ url: "https://hub.example", hubs: { trantor: "https://hub.example" }, unrelated: { keep: true }, machines: { [snapshot.machine]: { name: "Julian's Mac Studio", ssh: "julian@office-mac", versions: "", checkedAt } } });
  const blankRow = { label: snapshot.machine, name: "Julian's Mac Studio", ssh: "julian@office-mac", versions: "" };
  const upgradedOutput = `v22.1.0\n0.18.205\nherdr 1.0\n${JSON.stringify(snapshot)}`;
  const saved = () => knownMachines(JSON.parse(readFileSync(path)));
  const savedEntry = () => JSON.parse(readFileSync(path)).machines[snapshot.machine];
  check("a machine saved without its versions is asked again and keeps the answer", () => {
    try {
      writeFileSync(path, JSON.stringify(blank()));
      const asks = sshCalls.length;
      const [row] = refreshVersions(knownMachines(blank()), { path, run });
      assert.deepEqual(row, { ...blankRow, versions: "v22.1.0 · 0.18.175 · herdr 1.0" });
      assert.equal(sshCalls.length - asks, 1);
      assert.equal(savedEntry().versions, row.versions);
      assert.equal(savedEntry().checkedAt > blank().machines[snapshot.machine].checkedAt, true);
      assert.equal(savedEntry().name, blankRow.name);
      assert.equal(JSON.parse(readFileSync(path)).unrelated.keep, true);
      assert.deepEqual(refreshVersions(knownMachines(JSON.parse(readFileSync(path))), { path, run }), [row]);
      assert.equal(sshCalls.length - asks, 1);
    } finally { writeFileSync(path, before); }
  });
  check("an unanswered ask leaves the entry as it is and is not repeated within the hour", () => {
    try {
      writeFileSync(path, JSON.stringify(blank()));
      const now = Date.now();
      let asks = 0;
      const offline = () => { asks++; throw new Error("ssh: connect to host 100.64.0.45 port 22: Connection refused"); };
      assert.deepEqual(refreshVersions(knownMachines(blank()), { path, run: offline, now }), [blankRow]);
      assert.equal(asks, 1);
      assert.equal(savedEntry().versions, "");
      assert.equal(savedEntry().failedAt, now);
      assert.deepEqual(refreshVersions(saved(), { path, run: () => assert.fail("asked again too soon"), now: now + VERSIONS_RETRY_MS - 1 }), [blankRow]);
      assert.deepEqual(refreshVersions(knownMachines(blank()), { path, run: offline, now: now + VERSIONS_RETRY_MS }), [blankRow]);
      assert.equal(asks, 2);
    } finally { writeFileSync(path, before); }
  });
  check("another machine's answer is not saved under this route", () => {
    try {
      writeFileSync(path, JSON.stringify(blank()));
      const elsewhere = `v22.1.0\n0.18.175\nherdr 1.0\n${JSON.stringify({ machine: "Other-Mac", health: { machine: "Other-Mac", memTotal: 1000 } })}`;
      assert.deepEqual(refreshVersions(knownMachines(blank()), { path, run: () => elsewhere }), [blankRow]);
      assert.equal(savedEntry().versions, "");
    } finally { writeFileSync(path, before); }
  });
  const dayOld = (checkedAt = Date.now() - VERSIONS_FRESH_MS) => ({ ...blank(), machines: { ...blank().machines, [snapshot.machine]: { ...blank().machines[snapshot.machine], versions: "v22.1.0 · 0.18.100 · herdr 1.0", checkedAt } } });
  const dayOldRow = { ...blankRow, versions: "v22.1.0 · 0.18.100 · herdr 1.0" };
  check("a saved version a day old is asked again in one SSH round trip and shows the upgrade", () => {
    try {
      writeFileSync(path, JSON.stringify(dayOld()));
      const now = Date.now();
      const asks = [];
      const askNewer = (_command, args) => { asks.push(args); return upgradedOutput; };
      const [row] = refreshVersions(knownMachines(dayOld()), { path, run: askNewer, now });
      assert.deepEqual(row, { ...blankRow, versions: "v22.1.0 · 0.18.205 · herdr 1.0" });
      assert.equal(asks.length, 1);
      assert.equal(asks[0].filter(arg => arg === "julian@office-mac").length, 1);
      assert.equal(savedEntry().versions, row.versions);
      assert.equal(savedEntry().checkedAt, now);
      assert.equal(Object.hasOwn(savedEntry(), "failedAt"), false);
      assert.equal(JSON.parse(readFileSync(path)).unrelated.keep, true);
      assert.deepEqual(refreshVersions(saved(), { path, run: () => assert.fail("asked a machine checked today"), now: now + VERSIONS_FRESH_MS - 1 }), [row]);
      assert.deepEqual(refreshVersions(saved(), { path, run: askNewer, now: now + VERSIONS_FRESH_MS }), [row]);
      assert.equal(asks.length, 2);
    } finally { writeFileSync(path, before); }
  });
  check("a machine checked inside the window costs no SSH call, whatever its saved version says", () => {
    try {
      const checkedAt = Date.now() - VERSIONS_FRESH_MS + 1;
      writeFileSync(path, JSON.stringify(dayOld(checkedAt)));
      assert.deepEqual(refreshVersions(knownMachines(dayOld(checkedAt)), { path, run: () => assert.fail("asked a machine checked today"), now: checkedAt + VERSIONS_FRESH_MS - 1 }), [dayOldRow]);
      assert.equal(savedEntry().checkedAt, checkedAt);
      assert.deepEqual(refreshVersions(knownMachines(dayOld(checkedAt)), { path, run: () => upgradedOutput, now: checkedAt + VERSIONS_FRESH_MS }), [{ ...blankRow, versions: "v22.1.0 · 0.18.205 · herdr 1.0" }]);
    } finally { writeFileSync(path, before); }
  });
  check("a failed re-ask keeps yesterday's versions and is not repeated within the hour", () => {
    try {
      const checkedAt = Date.now() - VERSIONS_FRESH_MS;
      writeFileSync(path, JSON.stringify(dayOld(checkedAt)));
      const now = Date.now();
      let asks = 0;
      const offline = () => { asks++; throw new Error("ssh: connect to host 100.64.0.45 port 22: Connection refused"); };
      assert.deepEqual(refreshVersions(knownMachines(dayOld(checkedAt)), { path, run: offline, now }), [dayOldRow]);
      assert.equal(asks, 1);
      assert.equal(savedEntry().versions, dayOldRow.versions);
      assert.equal(savedEntry().checkedAt, checkedAt);
      assert.equal(savedEntry().failedAt, now);
      assert.deepEqual(refreshVersions(saved(), { path, run: () => assert.fail("asked again too soon"), now: now + VERSIONS_RETRY_MS - 1 }), [dayOldRow]);
      assert.deepEqual(refreshVersions(saved(), { path, run: () => upgradedOutput, now: now + VERSIONS_RETRY_MS }), [{ ...blankRow, versions: "v22.1.0 · 0.18.205 · herdr 1.0" }]);
      assert.equal(asks, 1);
      assert.equal(Object.hasOwn(savedEntry(), "failedAt"), false);
      assert.equal(savedEntry().checkedAt, now + VERSIONS_RETRY_MS);
    } finally { writeFileSync(path, before); }
  });
  check("a saved version with no check time is asked once", () => {
    try {
      const entry = { ...dayOld().machines[snapshot.machine] };
      delete entry.checkedAt;
      writeFileSync(path, JSON.stringify({ ...blank(), machines: { [snapshot.machine]: entry } }));
      assert.deepEqual(refreshVersions(knownMachines({ machines: { [snapshot.machine]: entry } }), { path, run: () => upgradedOutput, now: Date.now() }), [{ ...blankRow, versions: "v22.1.0 · 0.18.205 · herdr 1.0" }]);
      assert.equal(savedEntry().checkedAt > 0, true);
    } finally { writeFileSync(path, before); }
  });
  check("a machine without herdr shows it missing beside the versions it has", () => {
    const commands = [];
    const remote = (_command, args) => {
      if (args.includes("-G")) return "user fixture\nport 22";
      commands.push(args.at(-1));
      return inventory({ herdr: ["", 127] }, snapshot);
    };
    assert.equal(probeMachine("studio", remote, { optional: ["herdr"] }).versions, "v22.1.0 · 0.18.175 · herdr missing");
    assert.throws(() => probeMachine("studio", remote), /herdr is missing/);
    assert.equal(commands.length, 2);
  });
  const config = JSON.parse(before);
  let beats = 0;
  const signer = async () => ({ name: "operator" });
  const placements = await placementMachines("trantor", { config, signer, hub: "https://hub.example", get: async () => ({ ok: true, json: { machines: [] } }), probe: () => snapshot, post: async (_url, body) => { beats++; assert.equal(body.machine, snapshot.machine); return { ok: true }; } });
  check("first seat is enabled only after a real health sample reaches the hub", () => { assert.equal(placements[0].available, true); assert.equal(beats, 1); });
  const rejected = await placementMachines("trantor", { config, signer, get: async () => ({ ok: true, json: { machines: [] } }), probe: () => snapshot, post: async () => ({ ok: false, reason: "not enrolled" }) });
  check("rejected health and stale heartbeats cannot authorize placement", () => {
    assert.equal(rejected[0].available, false); assert.match(rejected[0].reason, /not enrolled/);
    assert.equal(freshHealth({ ts: Date.now() - 100_000 }), false);
    assert.equal(freshHealth({ ts: Date.now() + 1000 }), false);
  });
  const wrong = await placementMachines("trantor", { config, signer, get: async () => ({ ok: true, json: { machines: [] } }), probe: () => ({ ...snapshot, machine: "different" }), post: async () => assert.fail("wrong machine must not heartbeat") });
  check("a route to a different machine is unavailable", () => { assert.equal(wrong[0].available, false); assert.match(wrong[0].reason, /different machine/); });
  const context = { project: "trantor", hub: "https://hub.example", env: { AGENT_BUS_DIR: dir }, home: dir };
  const syncCalls = [];
  const deps = { signer, placements: async () => placements, sync: (route, opts) => { syncCalls.push([route, opts.machine]); return { status: "skipped", reason: "missing" }; }, run: (_command, args) => {
    assert.equal(syncCalls.length, 1);
    assert.match(args.at(-1), /TRANTOR_EXPECT_MACHINE=Office-Mac-Studio/);
    assert.match(args.at(-1), /CREW_MUX=herdr/);
    assert.match(args.at(-1), /trantor up codex/);
    return JSON.stringify({ ok: true, seat: "codex-12" });
  }, get: async () => ({ ok: true, json: { peers: [{ session: "codex-12:trantor", online: true, machine: snapshot.machine }] } }) };
  const started = await upElsewhere(context, snapshot.machine, ["codex"], deps);
  check("remote start syncs leak-deny before starting and verifies the resulting seat's machine", () => {
    assert.equal(started.ok, true);
    assert.deepEqual(syncCalls, [["julian@office-mac", snapshot.machine]]);
  });
  syncCalls.length = 0;
  const misplaced = await upElsewhere(context, snapshot.machine, ["codex"], { ...deps, get: async () => ({ ok: true, json: { peers: [] } }) });
  check("SSH success without bus registration is a failure", () => assert.equal(misplaced.ok, false));
  await assert.rejects(upElsewhere({ ...context, hub: "http://127.0.0.1:4477" }, snapshot.machine, ["codex"], deps), /reachable from both/);
  check("placement flag is stripped before agent parsing and remote arguments quoted", () => {
    assert.deepEqual(takeMachine(["codex", "--machine", "office", "--task", "code"]), { machine: "office", args: ["codex", "--task", "code"] });
    assert.throws(() => takeMachine(["codex", "--machine"]));
    assert.match(remoteUpCommand("trantor", ["x; touch bad"], "https://hub.example", "office"), /'x; touch bad'/);
  });
  const occupied = await remoteOccupied(context, async () => ({ ok: true, json: { peers: [{ session: "codex:trantor" }, { session: "kimi:another" }, { session: "codex-2:trantor", online: false }] } }), signer);
  check("remote allocation excludes existing project seats, including offline names", () => assert.deepEqual(occupied, ["codex", "codex-2"]));
  await assert.rejects(remoteOccupied(context, async () => ({ ok: false }), signer), /no remote seat started/);
  const fixtureBin = join(dir, "bin"); mkdirSync(fixtureBin);
  writeFileSync(join(fixtureBin, "ssh"), `#!${process.execPath}\nprocess.stdout.write(process.argv.includes('-G') ? 'user julian\\nport 22' : process.argv.at(-1).includes('capture os') ? ${JSON.stringify(inventory({ herdr: ["herdr 1.0"] }, snapshot))} : ${JSON.stringify(output)});\n`, { mode: 0o755 });
  const env = { ...drillEnv(), HOME: dir, AGENT_BUS_DIR: dir, PATH: `${fixtureBin}:${process.env.PATH}` };
  const cli = args => spawnSync(process.execPath, [join(root, "bin/cli.mjs"), "machine", ...args, "--json"], { env, encoding: "utf8", cwd: root });
  check("public CLI lists and removes only the requested entry", () => {
    assert.equal(JSON.parse(cli(["list"]).stdout).machines[0].name, entry.name);
    assert.equal(cli(["remove", entry.label]).status, 0);
    assert.deepEqual(JSON.parse(cli(["list"]).stdout).machines, []);
    assert.equal(JSON.parse(readFileSync(path)).unrelated.keep, true);
    assert.equal(cli(["remove", entry.label]).status, 1);
  });
  check("public CLI add performs its probe and saves the chosen name", () => {
    const result = cli(["add", "--name", "Office computer", "--ssh", "julian@office-mac"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(JSON.parse(result.stdout).name, "Office computer");
  });
  check("public CLI list fills in the versions of a machine saved without them", () => {
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path)), machines: blank().machines }));
    const listed = JSON.parse(cli(["list"]).stdout);
    assert.equal(listed.machines[0].versions, "v22.1.0 · 0.18.175 · herdr 1.0");
    assert.equal(savedEntry().versions, listed.machines[0].versions);
    assert.equal(JSON.parse(cli(["list"]).stdout).machines[0].name, blankRow.name);
  });
  check("public CLI list shows a remote upgrade made after the versions were saved", () => {
    const config = JSON.parse(readFileSync(path));
    writeFileSync(path, JSON.stringify({ ...config, machines: dayOld().machines }));
    const listed = JSON.parse(cli(["list"]).stdout);
    assert.equal(listed.machines[0].versions, "v22.1.0 · 0.18.175 · herdr 1.0");
    assert.equal(savedEntry().versions, listed.machines[0].versions);
    assert.equal(savedEntry().checkedAt > dayOld().machines[snapshot.machine].checkedAt, true);
  });
  check("remove does not call SSH or stop seats", () => { removeMachine(snapshot.machine, path); assert.deepEqual(knownMachines(JSON.parse(readFileSync(path))), []); });
  const hubDir = join(dir, "hub"); mkdirSync(hubDir);
  hub = await startTestHub({ dir: hubDir });
  const response = await fetch(`${hub.base}/machines/health`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(snapshot.health) });
  check("hub accepts default host IDs for heartbeat without machineLabel opt-in", () => assert.equal(response.status, 200));
  const health = await (await fetch(`${hub.base}/machines/health`)).json();
  check("default host ID remains visible on the hub health surface", () => assert.equal(health.machines[0].machine, snapshot.machine));
} finally { if (hub) await hub.stop(); rmSync(dir, { recursive: true, force: true }); }
console.log(`${checks} machine setup checks passed`);
