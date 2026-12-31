// #19194: the hub decides whether a machine may be rented, and holds what it cost.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuthRuntime } from "../../hub/auth.mjs";
import { routeRentals } from "../../hub/routes/rentals.mjs";
import { machineName, readName } from "../../lib/rent/money.mjs";

const MIN = 60_000, HOUR = 60 * MIN;
const seat = { name: "claude-1:alpha", kind: "agent", pubkey: "k-seat", scopes: [{ project: "alpha", role: "write" }] };
const lead = { name: "studio:alpha", kind: "agent", pubkey: "k-lead", scopes: [{ project: "alpha", role: "owner" }] };
const person = { name: "pat@studio", kind: "human", pubkey: "k-pat", scopes: [{ project: "*", role: "owner" }] };

function world() {
  const state = { aliases: {}, projectMeta: { alpha: { brief: "kept" } }, tasks: [{ id: 7, project: "alpha" }, { id: 8, project: "beta" }],
    peers: { "studio:alpha": { project: "alpha", kind: "orch", pubkey: "k-lead" }, "claude-1:alpha": { project: "alpha", kind: "agent", pubkey: "k-seat" } } };
  const w = { now: 1_800_000_000_000, events: [], state };
  const auth = createAuthRuntime({ state, markDirty: () => {}, AUTH_MODE: "enforce" });
  const call = (method, P, who, given) => routeRentals({ req: { method }, res: {}, P, q: method === "GET" ? given : {}, auth: { ok: true, identity: who, pubkey: who.pubkey },
    ctx: { ...auth, state, now: () => w.now, markDirty: () => {}, stored: async () => {}, pushEventToStreams: event => w.events.push(event), body: async () => given, json: (_res, status, body) => ({ status, ...body }) } });
  w.call = call;
  w.post = (what, given, who = seat) => call("POST", `/rentals/${what}`, who, { project: "alpha", ...given });
  w.get = (project = "alpha", who = seat) => call("GET", "/rentals", who, project ? { project } : {});
  w.start = more => w.post("start", { card: 7, gpu: "RTX 5090", provider: "RunPod", priceHour: 2, maxMs: HOUR, ...more });
  w.allow = (day, more) => w.post("limit", { day, ...more }, person);
  // A machine whose owner speaks up every minute for this long.
  w.runs = async (id, ms) => { let last; for (const end = w.now + ms; w.now < end;) { w.now += MIN; last = await w.post("sign", { id }); } return last; };
  return w;
}

test("without a limit nothing is rented, and the answer says how to set one", async () => {
  const w = world(), no = await w.start();
  assert.equal(no.status, 409);
  assert.match(no.error, /has no money limit.*trantor rent limit alpha 5/);
  assert.equal((await w.get()).rentals.length, 0);
});

test("a person sets the limit, the orchestrator only with the operator's yes, a seat never", async () => {
  const w = world();
  assert.equal((await w.post("limit", { day: 5, note: "they said yes" }, seat)).status, 403);
  assert.match((await w.post("limit", { day: 5 }, lead)).error, /operator's yes in the note/);
  assert.equal((await w.post("limit", { day: 5, note: "Yes, up to $5 a day" }, lead)).status, 200);
  assert.deepEqual([w.state.projectMeta.alpha.rent.limit.note, w.state.projectMeta.alpha.brief], ["Yes, up to $5 a day", "kept"]);
  assert.equal((await w.allow(6)).limit.day, 6);
  assert.equal((await w.allow(-1)).status, 400);
});

test("the whole --max must fit in what is left, running machines included", async () => {
  const w = world();
  await w.allow(5);
  assert.equal((await w.start()).status, 200);
  const both = await Promise.all([w.start(), w.start()]);
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409], "two starts at once never share the last dollars");
  assert.match(both.find(r => r.status === 409).error, /can cost \$2\.00.*has \$1\.00 left.*limit is \$5\.00 a day.*\$4\.00 is kept/);
  assert.equal((await w.start({ maxMs: 30 * MIN })).status, 200, "a shorter one fits");
});

test("a dearer machine than the project allows is refused, before and after the start", async () => {
  const w = world();
  await w.allow(20, { hour: 1.5 });
  assert.match((await w.start()).error, /costs \$2\.00 an hour, alpha allows at most \$1\.50/);
  const { rental } = await w.start({ priceHour: 1.4 });
  assert.match((await w.post("sign", { id: rental.id, priceHour: 1.9 })).stop, /more an hour/);
});

test("the cost is price times time, stops at the end, and leaves the day after 24 hours", async () => {
  const w = world();
  await w.allow(5);
  const { rental } = await w.start();
  await w.runs(rental.id, 30 * MIN);
  assert.equal((await w.get()).rentals[0].cost, 1);
  assert.equal((await w.post("end", { id: rental.id, why: "the job is done" })).rental.cost, 1);
  w.now += 3 * HOUR;
  const later = await w.get();
  assert.deepEqual([later.spentDay, later.left, later.rentals[0].running, later.rentals[0].why], [1, 4, false, "the job is done"]);
  w.now += 24 * HOUR;
  const next = await w.get();
  assert.deepEqual([next.spentDay, next.spentMonth, next.left], [0, 1, 5]);
});

test("a running machine is told to stop at its --max, at the day's limit, and when somebody else ended it", async () => {
  const w = world();
  await w.allow(5);
  const one = (await w.start()).rental;
  assert.equal((await w.post("sign", { id: one.id })).stop, "");
  assert.match((await w.runs(one.id, HOUR)).stop, /--max is over/);
  await w.post("end", { id: one.id, why: "x" });
  const two = (await w.start()).rental;
  w.now += MIN;
  await w.allow(1);
  assert.match((await w.post("sign", { id: two.id })).stop, /money limit of the day/);
  await w.allow(5);
  assert.equal((await w.post("sign", { id: two.id })).stop, "");
  await w.post("end", { id: two.id, why: "stopped by trantor rent stop" });
  assert.match((await w.post("sign", { id: two.id })).stop, /stopped by/);
});

test("a machine nobody speaks for stops counting, and says that nobody saw it go; a sign takes that back", async () => {
  const w = world();
  await w.allow(5);
  const { rental } = await w.start();
  w.now += 40 * MIN;
  const lost = (await w.get()).rentals[0];
  assert.deepEqual([lost.running, lost.confirmed, lost.why, Math.round(lost.cost * 100)], [false, false, "no sign of life any more", 33]);
  await w.post("sign", { id: rental.id });
  assert.equal((await w.get()).rentals[0].running, true);
});

test("a machine nobody saw go stays unsure until a person says that they looked, and that is written down", async () => {
  const w = world();
  await w.allow(5);
  const { rental } = await w.start(), said = who => w.post("checked", { id: rental.id }, who);
  assert.match((await said(person)).error, /is still running, so it cannot be written down as off/);
  w.now += 40 * MIN;
  const lost = (await w.get()).rentals[0];
  assert.deepEqual([lost.running, lost.unsure, lost.site], [false, true, "runpod.io"]);
  for (const who of [seat, lead]) assert.match((await said(who)).error, /Only a person/);
  assert.equal((await w.get()).rentals[0].unsure, true);
  const looked = (await said(person)).rental;
  assert.deepEqual([looked.unsure, looked.confirmed, looked.checked], [false, false, { by: person.name, at: w.now }], "nobody saw it go, and it says who looked");
  w.now += MIN;
  assert.equal((await said({ ...person, name: "sam" })).rental.checked.by, person.name, "the first look counts");
  w.now += MIN;
  for (const who of [seat, lead]) assert.equal((await w.post("checked", { id: rental.id, off: false }, who)).status, 403);
  const back = (await w.post("checked", { id: rental.id, off: false }, person)).rental, [first, second] = back.looks;
  assert.deepEqual([back.unsure, back.checked], [true, undefined], "taken back, it may cost again");
  assert.deepEqual([first, second], [{ by: person.name, at: w.now - 2 * MIN, off: true }, { by: person.name, at: w.now, off: false }], "both are written down");
  assert.equal((await w.post("checked", { id: rental.id, off: false }, person)).rental.looks.length, 2, "the same again changes nothing");
  await said(person);
  await w.post("sign", { id: rental.id });
  const alive = (await w.get()).rentals[0];
  assert.deepEqual([alive.running, alive.checked], [true, undefined], "it speaks again, so that look was wrong");
  w.now += 40 * MIN;
  assert.equal((await w.get()).rentals[0].unsure, true);
  await w.post("end", { id: rental.id, why: "ended by the keeper" });
  assert.equal((await w.get()).rentals[0].unsure, false);
  assert.equal((await w.post("checked", { id: rental.id, off: false }, person)).rental.unsure, false, "the service itself confirmed that end");
});

test("a machine nobody saw go is never cleared away, however old it is", async () => {
  const w = world();
  await w.allow(5);
  const { rental } = await w.start();
  await w.get();
  w.now += 500 * 24 * HOUR;
  await w.get();
  assert.equal((await w.start()).status, 200);
  assert.ok((await w.get()).rentals.some(row => row.id === rental.id && row.unsure));
});

test("a wish to switch off reaches the owner, and the machine counts as running until somebody saw it go", async () => {
  const w = world();
  await w.allow(5);
  const { rental } = await w.start();
  w.now += 5 * MIN;
  assert.equal((await w.post("stop", { id: rental.id }, person)).status, 200);
  await w.post("stop", { id: rental.id }, seat);
  const asked = (await w.get()).rentals[0];
  assert.deepEqual([asked.running, asked.confirmed, asked.stopAsked], [true, false, { by: person.name, at: w.now }], "the first wish counts");
  assert.match((await w.post("sign", { id: rental.id })).stop, /switched off by pat@studio/);
  w.now += 2 * MIN;
  assert.ok((await w.get()).rentals[0].cost > asked.cost, "it costs until it is gone");
  await w.post("end", { id: rental.id, why: "switched off by pat@studio" });
  const over = (await w.post("stop", { id: rental.id }, person)).rental;
  assert.deepEqual([over.running, over.confirmed, over.why], [false, true, "switched off by pat@studio"]);
  assert.equal((await w.post("stop", { id: "nothere" }, person)).status, 404);
});

test("the answer says what runs, the latest end, and where this person may set the limit", async () => {
  const w = world();
  w.state.tasks[0].title = "Hair for the figure";
  await w.allow(5);
  const { rental } = await w.start(), [row] = (await w.get()).rentals;
  assert.deepEqual([row.title, row.latestEnd - row.startedAt], ["Hair for the figure", HOUR + 3 * MIN]);
  assert.ok(rental.latestEnd);
  assert.deepEqual((await w.get("", person)).canLimit, ["alpha"]);
  assert.deepEqual((await w.get("", lead)).canLimit, []);
  const phone = { ...person, name: "phone", scopes: [{ project: "*", role: "approver" }] };
  assert.deepEqual((await w.get("", phone)).canLimit, []);
  assert.equal((await w.post("limit", { day: 9 }, phone)).status, 403, "who may only approve cannot raise the limit");
});

test("other projects see nothing, the card must be the project's, and the event says only which project", async () => {
  const w = world();
  await w.allow(5);
  assert.match((await w.start({ card: 8 })).error, /#8 is not a card of alpha/);
  const { rental } = await w.start();
  const other = { ...seat, name: "claude-1:beta", scopes: [{ project: "beta", role: "write" }] };
  assert.equal((await w.get("alpha", other)).status, 403);
  assert.equal((await w.post("end", { id: rental.id, why: "x" }, other)).status, 403);
  assert.deepEqual((await w.get("", other)).projects, []);
  assert.deepEqual((await w.get("", person)).projects.map(p => p.project), ["alpha"]);
  assert.ok(w.events.length);
  for (const event of w.events) assert.deepEqual(event, { type: "rent.changed", project: "alpha" });
});

test("a machine's name says which rental, until when and for whom; other names are not ours", () => {
  const named = readName(machineName({ id: "0011aabb0011aabb", deadline: 1_800_000_000_000, project: "My_App" }));
  assert.deepEqual([named.id, named.deadline, named.isFor("My_App"), named.isFor("other")], ["0011aabb0011aabb", 1_800_000_000_000, true, false]);
  for (const name of ["studio-3d", "trantor-rent-", "x trantor-rent-0011aabb-1800000000-a", undefined]) assert.equal(readName(name), null);
});

const service = async (w, id) => (await w.call("GET", "/rentals/providers", seat, {})).providers.find(row => row.id === id);
const credits = w => w.start({ gpu: "L40S", provider: "Higgsfield", priceHour: 71 });

test("the hub shows every service from the start, keeps the last balance over a failed reading, and takes nothing else", async () => {
  const w = world(), say = reading => w.call("POST", "/rentals/providers", seat, reading);
  assert.deepEqual((await w.call("GET", "/rentals/providers", seat, {})).providers.map(row => [row.id, row.state]),
    ["runpod", "vast", "higgsfield", "colab", "cerebras"].map(id => [id, "no account"]));
  await say({ provider: "vast", machine: "studio-mac", accounts: [{ name: "primary", amount: 2.52 }, { name: "secondary", amount: 18.7 }], prices: [{ gpu: "RTX 5090", hour: 0.5 }] });
  w.now += 90 * MIN;
  await say({ provider: "runpod", accounts: [{ name: "", amount: 48 }] });
  assert.equal((await service(w, "runpod")).fresh, true);
  w.now += MIN;
  await say({ provider: "runpod", error: "the balance could not be read: away" });
  assert.equal((await service(w, "runpod")).fresh, false, "a minute old, but the last try failed");
  await say({ provider: "runpod", prices: [{ gpu: "RTX 5090", hour: 1.39 }] });
  assert.equal((await service(w, "runpod")).fresh, false, "a price list alone says nothing about the balance");
  await say({ provider: "runpod", accounts: [{ name: "", amount: 48 }] });
  await say({ provider: "runpod", prices: [{ gpu: "RTX 5090", hour: 1.39 }], error: "the balance could not be read: away" });
  assert.equal((await service(w, "runpod")).fresh, false, "the prices came, the balance did not");
  await say({ provider: "runpod", accounts: [{ name: "", amount: 48 }], error: "the prices could not be read: away" });
  assert.equal((await service(w, "runpod")).fresh, true, "the balance was read");
  w.now -= MIN;
  await say({ provider: "vast", error: "away" });
  const vast = await service(w, "vast");
  assert.equal(vast.fresh, false, "old, and the last try failed");
  assert.deepEqual([Math.round(vast.amount * 100), vast.ageMs, vast.by, vast.error, vast.state, vast.cheapest], [2122, 90 * MIN, "studio-mac", "away", "ready", { gpu: "RTX 5090", hour: 0.5 }]);
  for (const bad of [{ provider: "elsewhere", accounts: [{ name: "", amount: 1 }] }, { provider: "vast" }, { provider: "vast", accounts: [{ name: "", amount: 1, key: "secret" }] }]) assert.equal((await say(bad)).status, 400);
  await say({ provider: "colab", accounts: [{ name: "", amount: 80 }], byHand: true });
  const colab = await service(w, "colab");
  assert.deepEqual([colab.byHand, colab.by, colab.at], [true, seat.name, w.now]);
});

test("a start is refused by the balance as well as by the limit, and one service's balance is shared by all projects", async () => {
  const w = world(), say = amount => w.call("POST", "/rentals/providers", seat, { provider: "runpod", accounts: [{ name: "", amount }] });
  await w.allow(5);
  await say(1.5);
  assert.match((await w.start()).error, /can cost \$2\.00, and RunPod has \$1\.50 left\. Nothing is rented/);
  assert.equal((await w.get()).rentals.length, 0);
  await say(3);
  assert.equal((await w.start()).status, 200);
  assert.match((await w.start()).error, /RunPod has \$1\.00 left, with \$2\.00 kept/);
});

test("credits have a limit of their own, need a fresh balance, and are never added to dollars", async () => {
  const w = world(), say = amount => w.call("POST", "/rentals/providers", seat, { provider: "higgsfield", accounts: [{ name: "", amount }] });
  await w.allow(5);
  assert.match((await credits(w)).error, /no credit limit.*trantor rent limit alpha --credits 100/);
  assert.deepEqual((({ day, credits: more }) => [day, more])((await w.post("limit", { credits: 100 }, person)).limit), [5, 100], "the dollars stay");
  assert.match((await credits(w)).error, /Nobody has read what is left at Higgsfield in the last hour/);
  await say(60);
  assert.match((await credits(w)).error, /can cost 71 credits, and Higgsfield has 60 credits left/);
  await say(1005.9);
  const { rental } = await credits(w);
  assert.deepEqual([rental.unit, rental.bySession], ["credits", true]);
  assert.equal(rental.latestEnd, rental.deadline, "nothing ends it three minutes later");
  assert.match((await credits(w)).error, /alpha has 29 credits left: the limit is 100 credits a day/);
  w.now += 30 * MIN;
  const view = await w.get();
  assert.deepEqual([view.spentDay, view.left, view.credits.day, view.rentals[0].running], [0, 5, 35.5, true], "it gives no signs and still counts");
  assert.match((await w.post("stop", { id: rental.id }, person)).error, /only that session or you at Higgsfield/);
  w.now += HOUR;
  const over = (await w.get()).rentals[0];
  assert.deepEqual([over.running, over.confirmed, over.cost], [false, false, 71], "never more than its time, and nobody claims it is off");
  for (const provider of ["Google Colab", "Cerebras"]) assert.ok((await w.start({ provider })).status >= 400);
});
