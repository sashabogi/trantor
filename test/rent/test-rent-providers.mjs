// #19232: several rental services: what is left there, which account pays, and no start without enough money.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { creditsReader } from "../../lib/rent/higgsfield.mjs";
import { rentKeeper } from "../../lib/rent/keeper.mjs";
import { rentKey, vastAccounts } from "../../lib/rent/key.mjs";
import { firstProcess } from "../../lib/rent/machine.mjs";
import { machineName } from "../../lib/rent/money.mjs";
import { parseRentArgs } from "../../lib/rent/options.mjs";
import { PROVIDERS, providerOf, rentLine, shownProvider, tooPoor } from "../../lib/rent/providers.mjs";
import { balanceReader, readingOf } from "../../lib/rent/reader.mjs";
import { rentRun } from "../../lib/rent/run.mjs";
import { runpod } from "../../lib/rent/runpod.mjs";
import { vast } from "../../lib/rent/vast.mjs";
import { KEY, startRunpod } from "../lib/runpod-stand-in.mjs";
import { KEYS, startVast } from "../lib/vast-stand-in.mjs";

const MIN = 60_000, HOUR = 60 * MIN;
const accounts = ["primary", "secondary"].map(name => ({ name, key: KEYS[name] })), pause = () => Promise.resolve();
async function market(t) {
  const cloud = await startVast();
  t.after(cloud.stop);
  return { cloud: cloud.state, provider: vast({ accounts, api: cloud.url, pause }) };
}
let made = 0;
function job(provider, more = {}) {
  const rental = { id: `aa112233bb${String(++made).padStart(4, "0")}`, project: "alpha", deadline: Date.now() + 60 * MIN }, seen = { started: [], ended: [], told: [], said: [] };
  const door = { alive: async () => true, send: async () => {}, run: async () => 0, fetch: async () => true };
  const deps = { provider, out: "ignore", signMs: 20, stepMs: 10, signal: new AbortController().signal, connect: () => door, say: text => seen.said.push(text), hub: {
    start: async body => { seen.started.push(body); return { rental }; }, sign: async () => ({ now: Date.now(), until: Date.now() + MIN, stop: "" }),
    end: async body => { seen.ended.push(body.why); return { rental: { cost: 0.1 } }; }, balances: async (...reading) => { seen.told.push(reading); } } };
  const options = { gpu: "RTX 5090", disk: 40, image: "i", card: 7, maxMs: 60 * MIN, command: ["true"], ...more };
  return { seen, run: () => rentRun({ options, root: "/", paths: [], get: [] }, deps) };
}

test("Vast.ai: data centers only, the account with enough money pays, and the machine is deleted there", { timeout: 30_000 }, async t => {
  const { cloud, provider } = await market(t), { run, seen } = job(provider, { maxMs: 10 * HOUR });
  const result = await run();
  assert.deepEqual([result.exit, result.gone, cloud.machines.size], [0, true, 0], result.why);
  const order = cloud.calls.find(call => call.method === "PUT");
  assert.deepEqual([order.account, order.path], ["secondary", "/api/v0/asks/12/"], "$2.52 is not enough for 10 hours, and the cheaper offer 11 is a stranger's");
  assert.equal(cloud.calls.find(call => call.path.includes("bundles")).body.datacenter.eq, true);
  assert.equal(seen.started[0].priceHour, 0.55, "checked at the dearest of the offers it may take");
  assert.deepEqual(seen.told, [["vast", [{ name: "primary", amount: 2.52 }, { name: "secondary", amount: 18.7 }]]]);
  assert.ok(!JSON.stringify([order.body, seen]).includes("stand-in-vast"), "no key leaves this computer");
  assert.match(order.body.args.at(-1), /ownkey=\$CONTAINER_API_KEY; unset CONTAINER_API_KEY/);
});

test("a stranger's machine only on request, and never together with --private", async t => {
  const { provider } = await market(t);
  assert.equal((await provider.price("RTX 5090", { disk: 40, anyHost: true })).offers[0].id, 11);
  assert.equal((await provider.price("rtx pro 6000", { disk: 40 })).offers[0].id, 15);
  await assert.rejects(provider.price("H100", { disk: 40 }), /no "H100" in a data center right now.*never for private files.*RTX 5090/);
  const line = ["--provider", "vast", "--project", "a", "--card", "1", "--gpu", "x", "--max", "30m"], parse = (...more) => parseRentArgs([...line, ...more, "--", "true"]);
  assert.deepEqual([parse().provider, parse().anyHost, parse("--any-host").anyHost, parse("--private").private], ["vast", false, true, true]);
  assert.throws(() => parse("--private", "--any-host"), /never go to a machine of --any-host/);
  assert.throws(() => parseRentArgs([...line.with(1, "higgsfield"), "--", "true"]), /runpod or vast.*connector/);
});

test("too little money, or a balance nobody can read: nothing is ordered and the hub writes nothing down", async t => {
  const { cloud, provider } = await market(t), pod = await startRunpod();
  t.after(pod.stop);
  cloud.credit = { primary: 0.1, secondary: 0.3 };
  const poor = job(provider);
  await assert.rejects(poor.run(), /60 min on this machine can cost \$0\.55, and Vast\.ai has \$0\.30 left\. Nothing is rented\. Add money at cloud\.vast\.ai first\. That is the fuller one of 2 accounts, secondary/);
  assert.equal(poor.seen.told.length, 1, "the hub learns the balance all the same");
  const rich = runpod({ key: KEY, api: pod.url, pause }), blind = job(rich);
  pod.state.balance = null;
  const error = await blind.run().catch(cause => cause);
  assert.match(error.message, /What is left at RunPod could not be read, so nothing is rented.*billing:read/);
  assert.ok(!error.message.includes(KEY));
  pod.state.balance = 1.5;
  pod.state.add(machineName({ id: "00112233aabbccdd", deadline: Date.now() + 30 * MIN, project: "beta" }));
  await assert.rejects(job(rich).run(), /has \$0\.80 left, with \$0\.70 kept for machines that are running/);
  for (const { seen } of [poor, blind]) assert.deepEqual(seen.started, []);
  assert.ok(![...cloud.calls, ...pod.state.calls].some(call => call.method === "PUT" || (call.method === "POST" && !call.path.includes("bundles"))));
});

test("an offer somebody else took leads to the next one, a lost answer never to a second machine", { timeout: 30_000 }, async t => {
  const { cloud, provider } = await market(t);
  cloud.taken.add(12);
  assert.equal((await job(provider).run()).exit, 0);
  assert.deepEqual(cloud.calls.filter(call => call.method === "PUT").map(call => call.path), ["/api/v0/asks/12/", "/api/v0/asks/13/"]);
  cloud.calls.length = 0;
  cloud.taken.clear();
  cloud.loseCreate = true;
  const lost = await job(provider).run();
  assert.deepEqual([lost.exit, lost.gone, cloud.machines.size], [1, true, 0], "found by its name and deleted");
  assert.equal(cloud.calls.filter(call => call.method === "PUT").length, 1);
});

test("Vast.ai sets no end itself, and the text says so when nobody saw the machine go", { timeout: 30_000 }, async t => {
  const { cloud, provider } = await market(t), { run, seen } = job(provider);
  cloud.keepAfterDelete = true;
  assert.deepEqual([(await run()).gone, seen.ended], [false, []]);
  assert.match(seen.said.at(-1), /NOT CONFIRMED.*Vast\.ai has no stop of its own, so make sure at cloud\.vast\.ai/);
  const script = firstProcess({ maxMs: MIN, goodbye: provider.goodbye });
  assert.match(script, /done\nfor again .*\n {2}curl .* -X DELETE .*instances\/\$own\/[\s\S]*exit 0$/);
  assert.doesNotMatch(firstProcess({ maxMs: MIN }), /curl/);
});

test("another computer ends Vast.ai machines on both accounts, also while RunPod does not answer", async t => {
  const { cloud, provider } = await market(t), said = [];
  const late = id => machineName({ id, deadline: Date.now() - 5 * MIN, project: "alpha" });
  cloud.add(late("aaaaaaaa"), "primary");
  cloud.add(late("bbbbbbbb"), "secondary", { actual_status: "exited" });
  const foreign = cloud.add("my own box", "secondary");
  const broken = { name: "RunPod", list: async () => { throw new Error("away"); } };
  await rentKeeper({ providers: () => [broken, provider], hub: { rentals: async () => [] }, say: text => said.push(text) })();
  assert.deepEqual([...cloud.machines.keys()], [String(foreign.id)]);
  assert.match(said.join("\n"), /at RunPod could not be checked: away/);
});

test("the keys of both Vast.ai accounts are read, the active one first, each account once", t => {
  const home = mkdtempSync(join(tmpdir(), "tt-rent-key-")), env = { HOME: home, TRANTOR_NO_KEYCHAIN: "1" };
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.deepEqual([vastAccounts({ env, home }), rentKey({ env, home })], [[], ""]);
  mkdirSync(join(home, ".vast"));
  writeFileSync(join(home, ".vast", "credentials.env"), "VAST_API_KEY_PRIMARY=one\nVAST_API_KEY_SECONDARY='two'\nexport VAST_API_KEY=two\n");
  assert.deepEqual(vastAccounts({ env, home }), [{ name: "secondary", key: "two" }, { name: "primary", key: "one" }]);
  assert.deepEqual(vastAccounts({ env: { ...env, VAST_API_KEY: "three" }, home }).map(account => account.name), ["main", "primary", "secondary"]);
});

test("the reader tells balances and prices every 15 minutes, never a key, and one broken service hides no other", async t => {
  const { cloud, provider } = await market(t), pod = await startRunpod(), told = [];
  t.after(pod.stop);
  pod.state.balance = null;
  let now = 0;
  const higgs = creditsReader({ ask: async () => '{"credits":1005.9,"email":"pat@example.invalid"}' }), away = creditsReader({ ask: async () => { throw new Error("no such command"); } });
  const read = balanceReader({ readers: () => [runpod({ key: KEY, api: pod.url, pause }), provider, higgs, away], say: async reading => { told.push(reading); }, now: () => now });
  await read();
  const by = id => told.find(reading => reading.provider === id);
  assert.equal(told.length, 3, "a computer without the command keeps quiet");
  assert.match(by("runpod").error, /balance could not be read.*billing:read/);
  assert.deepEqual([by("runpod").accounts, by("runpod").prices], [undefined, [{ gpu: "RTX 5090", hour: 1.39 }]]);
  assert.deepEqual(by("vast").prices, [{ gpu: "RTX 5090", hour: 0.5 }, { gpu: "RTX PRO 6000 S", hour: 1.2 }]);
  assert.deepEqual(by("higgsfield"), { provider: "higgsfield", accounts: [{ name: "", amount: 1005.9 }] });
  for (const secret of [KEY, ...Object.values(KEYS), "pat@example"]) assert.ok(!JSON.stringify(told).includes(secret));
  now = 14 * MIN; await read();
  assert.equal(told.length, 3);
  now = 15 * MIN; await read();
  assert.equal(told.length, 6);
  assert.equal(told.slice(3).some(reading => reading.prices), false, "prices are read less often");
  cloud.credit.primary = null;
  assert.ok((await readingOf(provider)).error);
});

test("each service says ready, needs money or no account; an old number keeps its age, credits never become dollars", () => {
  const now = 100 * HOUR, show = (id, reading) => shownProvider(providerOf(id), reading, now), one = (amount, at = now) => ({ accounts: [{ name: "", amount }], at });
  const prices = [{ gpu: "A", hour: 0.5 }, { gpu: "B", hour: 2 }];
  assert.equal(show("runpod", { ...one(48), prices }).state, "ready");
  assert.equal(show("runpod", { ...one(0.49), prices }).state, "needs money");
  assert.equal(show("vast", { accounts: [{ name: "a", amount: 0.4 }, { name: "b", amount: 0.4 }], at: now, prices }).state, "needs money", "two half-empty accounts are not one full");
  assert.equal(show("higgsfield", one(70)).state, "needs money");
  assert.equal(show("runpod", { error: "x" }).state, "not readable");
  assert.deepEqual(PROVIDERS.map(({ id }) => show(id).state), PROVIDERS.map(() => "no account"));
  assert.deepEqual([show("cerebras").kind, show("cerebras").amount], ["models", null]);
  const line = rentLine([show("runpod", { ...one(48.7), prices }), show("vast", { accounts: [{ name: "a", amount: 2.52 }, { name: "b", amount: 18.7 }], at: now, prices }),
    show("higgsfield", one(1005.9)), show("colab", one(80, now - 3 * HOUR)), show("cerebras")]);
  assert.equal(line, "RunPod $48, Vast $21, Higgsfield 1,006 credits, Colab 80 compute units (read 3 h ago)");
  assert.match(tooPoor({ provider: providerOf("higgsfield"), amount: 50, priceHour: 71, maxMs: HOUR }), /can cost 71 credits, and Higgsfield has 50 credits left/);
});
