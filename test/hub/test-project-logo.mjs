import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { generate } from "../../lib/identity.mjs";
import { hubWith } from "../lib/access-hub.mjs";
import { logoBytes, routeProjectLogo } from "../../hub/routes/project-logo.mjs";

function chunk(type, data) {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length); result.write(type, 4); data.copy(result, 8);
  let crc = 0xffffffff;
  for (const byte of result.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4);
  return result;
}
function picture(width = 128, tone = 90) {
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(128, 4); header[8] = 8; header[9] = 6;
  const pixels = Buffer.alloc(128 * 513, tone);
  for (let y = 0; y < 128; y++) pixels[y * 513] = 0;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

test("logo PNG boundary rejects broken, oversized and wrong-size images", () => {
  assert.ok(logoBytes(picture()));
  for (const bad of ["", "PHN2Zz4=", picture(256), "A".repeat(140000), picture().slice(0, -8)]) assert.equal(logoBytes(bad), null);
});

test("signed logo storage is private, owner-written, and chosen pictures survive discovery", async t => {
  const hub = await hubWith(t, { reader: ["pat", "human", "read orchard"], seat: ["kim:orchard", "agent", "write orchard"], foreign: ["lee", "human", "owner elsewhere"] });
  const path = "/project-logo?project=orchard";
  const found = { mode: "found", source: "app/icon.png", data: picture() };
  assert.equal((await hub.send(hub.foreign, "GET", path)).status, 403);
  assert.equal((await hub.send(hub.foreign, "POST", path, found)).status, 403);
  assert.equal((await hub.send(hub.seat, "POST", path, found)).status, 403);
  assert.equal((await hub.send(hub.reader, "POST", path, found)).status, 403);
  assert.equal((await hub.send(generate(), "GET", path)).status, 401);
  const first = await hub.send(hub.owner, "POST", path, found);
  assert.equal(first.status, 200);
  assert.match(first.body.logo.hash, /^[a-f0-9]{64}$/);
  assert.equal((await hub.send(hub.reader, "GET", path)).body.logo.data, found.data);
  assert.equal((await hub.send(hub.owner, "POST", path, { ...found, mode: "chosen", source: "picture.png" })).status, 200);
  assert.equal((await hub.send(hub.owner, "POST", path, found)).body.logo.mode, "chosen");
  assert.equal((await hub.send(hub.owner, "POST", path, { mode: "automatic" })).body.logo.mode, "found");
  assert.equal((await hub.send(hub.owner, "GET", path)).body.logo.source, "app/icon.png");
  assert.equal((await hub.send(hub.owner, "POST", path, { ...found, data: picture(32) })).status, 400);
  assert.equal((await hub.send(hub.owner, "POST", path, { ...found, data: "A".repeat(150000) })).status, 413);
});

test("GET revalidates an etag only after checking membership", async () => {
  let response, allowed = true, reads = 0;
  const headers = {}, res = { setHeader: (k, v) => { headers[k] = v; }, writeHead: n => { res.status = n; }, end: () => {} };
  const ctx = { canon: x => x, scopeAllows: () => allowed,
    projectLogos: { read: async () => { reads++; return { automatic: { hash: "abc" }, finder: "fixture" }; } },
    json: (_res, status, body) => { response = { status, body }; return true; } };
  const args = { req: { method: "GET", headers: {} }, res, q: { project: "orchard" }, P: "/project-logo", auth: { ok: true, identity: {} }, ctx };
  await routeProjectLogo(args);
  const etag = headers.ETag;
  args.req.headers["if-none-match"] = etag;
  await routeProjectLogo(args); assert.equal(res.status, 304);
  args.req.headers = {}; args.q.etag = response.body.etag;
  await routeProjectLogo(args); assert.equal(response.body.unchanged, true);
  allowed = false;
  await routeProjectLogo(args); assert.equal(response.status, 403); assert.equal(reads, 3);
});


test("the project's orchestrator can upload, another project's orchestrator cannot", async () => {
  let response;
  const ctx = {
    canon: x => x, scopeAllows: (_identity, _project, role) => role !== "owner",
    state: { projectMeta: {}, peers: { "lead:orchard": { project: "orchard", kind: "orch", pubkey: "lead-key" } } },
    body: async () => ({ mode: "found", data: picture(), source: "app/icon.png" }),
    json: (_res, status, body) => { response = { status, body }; return true; },
    projectLogos: { read: async () => null, update: async (_project, change) => change(null) }, now: () => 0,
  };
  const args = { req: { method: "POST", headers: {} }, res: {}, q: { project: "orchard" }, P: "/project-logo", auth: { ok: true, identity: { pubkey: "lead-key" } }, ctx };
  await routeProjectLogo(args); assert.equal(response.status, 200);
  args.q.project = "elsewhere";
  await routeProjectLogo(args); assert.equal(response.status, 403);
});

test("a fingerprint upgrades an existing hash and stays with the private hub copy", async t => {
  const hub = await hubWith(t, { reader: ["pat", "human", "read orchard"] });
  const path = "/project-logo?project=orchard";
  const logo = { mode: "found", source: "app/icon.png", data: picture() };
  const first = await hub.send(hub.owner, "POST", path, logo);
  const fingerprint = Array.from({ length: 1024 }, (_, i) => i % 256);
  const saved = await hub.send(hub.owner, "POST", path, { ...logo, fingerprint });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.logo.hash, first.body.logo.hash);
  assert.deepEqual(saved.body.logo.fingerprint, fingerprint);
  assert.deepEqual((await hub.send(hub.reader, "GET", path)).body.logo.fingerprint, fingerprint);
  for (const bad of [[1, 2], Array(1024).fill(256), Array(1024).fill("0")]) {
    assert.equal((await hub.send(hub.owner, "POST", path, { ...logo, fingerprint: bad })).status, 400);
  }
});

test("the first authenticated finder owns automatic updates across Macs", async t => {
  const hub = await hubWith(t, { second: ["pat", "human", "owner orchard"] });
  const path = "/project-logo?project=orchard";
  const a = { mode: "found", source: "app/icon.png", data: picture(128, 90) };
  const b = { ...a, data: picture(128, 140) };
  const first = await hub.send(hub.owner, "POST", path, a);
  assert.equal((await hub.send(hub.second, "POST", path, b)).body.logo.hash, first.body.logo.hash);
  const changed = await hub.send(hub.owner, "POST", path, b);
  assert.notEqual(changed.body.logo.hash, first.body.logo.hash);
  assert.equal((await hub.send(hub.second, "POST", path, a)).body.logo.hash, changed.body.logo.hash);
  assert.equal((await hub.send(hub.second, "POST", path, { ...a, mode: "chosen" })).body.logo.mode, "chosen");
  assert.equal((await hub.send(hub.owner, "POST", path, b)).body.logo.mode, "chosen");
  assert.equal((await hub.send(hub.second, "POST", path, { mode: "automatic" })).body.logo.hash, changed.body.logo.hash);
  assert.equal((await hub.send(hub.second, "POST", path, a)).body.logo.hash, changed.body.logo.hash);
});
