import assert from "node:assert/strict";
import { upElsewhere } from "../../bin/crew/remote-up.mjs";

const ctx = { project: "trantor", hub: "https://hub.example", env: { RELAY_SESSION: "test:trantor" } };
const names = ["kimi-12", "kimi-13", "codex-13", "codex-14"];
const rows = (machine = "linuxbox", online = true) => names.map(name => ({ session: `${name}:trantor`, lastSeen: Date.now(), online, machine }));
const response = peers => ({ ok: true, status: 200, json: { peers } });
let checks = 0;
async function check(label, snapshots, expected, pattern) {
  let reads = 0;
  let elapsed = 0;
  let launches = 0;
  const result = await upElsewhere(ctx, "linuxbox", ["kimi", "kimi", "codex", "codex"], {
    placements: async () => [{ label: "linuxbox", ssh: "linuxbox", available: true }],
    sync: () => {},
    run: () => { launches++; return JSON.stringify({ ok: true, seat: names.join(",") }); },
    get: async url => {
      assert.equal(url, "https://hub.example/peers?project=trantor");
      return snapshots[Math.min(reads++, snapshots.length - 1)];
    },
    now: () => elapsed,
    pause: async ms => { elapsed += ms; },
    registerTimeoutMs: 2000,
  });
  assert.equal(result.ok, expected, label);
  assert.equal(result.machine, "linuxbox");
  assert.equal(launches, 1);
  if (pattern) assert.match(result.reason, pattern);
  if (!expected) {
    const final = snapshots.at(-1);
    assert.match(result.reason, new RegExp(`HTTP ${final.status}`));
    for (const name of names) {
      const peer = final.json?.peers?.find(row => row.session === `${name}:trantor`);
      assert(result.reason.includes(JSON.stringify({ session: `${name}:trantor`, online: peer?.online ?? null, machine: peer?.machine ?? null, lastSeen: peer?.lastSeen ?? null })));
    }
  }
  assert.equal(reads, expected ? snapshots.length : 3);
  console.log(`ok ${++checks} - ${label}`);
}

await check("fresh bus peers gain their machine after the first read", [response(rows(undefined).map(({ machine, ...peer }) => peer)), response(rows())], true);
await check("all four seats already online on target return immediately", [response(rows())], true);
await check("missing seat appears on the next bus read", [response(rows().slice(0, 3)), response(rows())], true);
await check("transient read failure recovers without another launch", [{ ok: false, status: 503 }, response(rows())], true);
await check("wrong machine never counts as target presence", [response(rows("mac"))], false, /mac/);
await check("offline seats never count as online", [response(rows("linuxbox", false))], false, /not online/);
await check("missing machine remains unverified", [response(rows(""))], false, /unlabelled/);
await check("missing seat is named in failure", [response(rows().slice(0, 3))], false, /codex-14/);
await check("read failure is reported as inability to verify", [{ ok: false, status: 403 }], false, /read.*403/);
await check("other project's seats do not count", [response(rows().map(peer => ({ ...peer, session: peer.session.replace(":trantor", ":other") })))], false, /not online/);
console.log(`1..${checks}`);
