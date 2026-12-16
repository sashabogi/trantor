import { test } from "node:test";
import assert from "node:assert/strict";
import { diskNotices, deliverNotices, recipients } from "../../lib/disk-alerts.mjs";
import { DAY } from "../../lib/disk.mjs";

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
  const first = diskNotices(report(0, 50, 0), []);
  assert.equal(first.lines.length, 1);
  assert.match(first.lines[0].text, /baseline pending/);
  const next = diskNotices(report(24, 49, 21), [], first.next);
  assert.equal(next.lines.filter(row => row.owner).length, 1);
  assert.match(next.lines[0].text, /Top growers.*builds.*21.0 GB\/day/);
  assert.deepEqual(recipients(next.lines[0], peers), [peers[0], peers[3]]);
  assert.deepEqual(recipients(next.lines.at(-1), peers), [peers[0]]);
  assert.deepEqual(recipients({ owner: "seat:demo" }, peers), [peers[1]]);
  assert.deepEqual(diskNotices(report(25, 30, 22), [], next.next).lines, []);
});

test("first low reading alerts without inventing growth, desktop failures do not suppress bus delivery", async () => {
  const { lines } = diskNotices(report(0, 40, 0), []);
  assert.match(lines[0].text, /Largest folders/);
  const sent = [], logs = [];
  await deliverNotices([lines[0]], {
    hubs: ["fixture"], identity: {}, notify() { throw new Error("no display"); }, log: line => logs.push(line),
    request: async (url, options) => {
      if (url.endsWith("/peers")) return { ok: true, json: async () => ({ peers }) };
      sent.push(options.payload);
      return { ok: true };
    },
  });
  assert.ok(logs.includes("no display"));
  assert.deepEqual(sent.map(row => row.to), ["owner:demo", "owner:example"]);
  assert.ok(sent.every(row => row.kind === "alert"));
});
