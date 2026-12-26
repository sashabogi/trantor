import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { test } from "node:test";
import { INVITATION_MS, listenJoin, RECEIPT_LIMIT } from "../../lib/machine-join/listener.mjs";
import { accountName, hostPublicKey, invitationDevice, ipAddress, joinReceipt, tailnetAddress } from "../../lib/machine-join/validate.mjs";

const local = "100.100.0.1", invited = "100.100.0.2";
function wire(...fields) {
  return Buffer.concat(fields.map(value => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
    const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
    return Buffer.concat([length, bytes]);
  })).toString("base64");
}
const publicKey = `ssh-ed25519 ${wire("ssh-ed25519", Buffer.alloc(32, 1))}`;
const receipt = `agents\ncreated\n${publicKey}\n`;
const settings = { bindAddress: local, addresses: [invited], script: () => "#!/bin/sh\nprintf '%s\\n' fixture\n" };

// Real HTTP/TCP on loopback; only the Tailscale bind/source addresses are mapped by the fixture.
async function world(t, options = {}) {
  let answerSecret, peerAddress = invited;
  const invitation = await listenJoin({ ...settings, ...options, script: params => {
    answerSecret = params.replySecret;
    return (options.script || settings.script)(params);
  } }, { factory: config => {
    const server = createServer(config);
    server.on("connection", socket => {
      assert.equal(socket.remoteAddress, "127.0.0.1");
      Object.defineProperty(socket, "remoteAddress", { value: peerAddress });
    });
    const listen = server.listen.bind(server);
    server.listen = (options, callback) => {
      assert.equal(options.host, local); assert.equal(options.port, 0);
      return listen({ ...options, host: "127.0.0.1" }, callback);
    };
    return server;
  } });
  t.after(async () => { invitation.cancel(); await invitation.done; });
  const port = Number(new URL(invitation.origin).port);
  function send({ path = `/join/${invitation.code}`, method = "GET", body, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const requestHeaders = { ...headers };
      if (body !== undefined) {
        requestHeaders["Content-Type"] ??= "text/plain";
        requestHeaders["Content-Length"] ??= Buffer.byteLength(body);
      }
      const req = request({ host: "127.0.0.1", port, path, method, agent: false, localAddress: "127.0.0.1",
        headers: requestHeaders }, res => {
        const chunks = [];
        res.on("data", b => chunks.push(b));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString(), headers: res.headers }));
      });
      req.setTimeout(2000, () => req.destroy(new Error("Fixture request timed out.")));
      req.on("error", reject); req.end(body);
    });
  }
  return { invitation, port, send, setPeerAddress: address => { peerAddress = address; }, secret: () => answerSecret, post: (body, secret = answerSecret) => send({ path: "/joined", method: "POST", body, headers: { Authorization: `Bearer ${secret}` } }) };
}

test("validates names and canonical Tailscale addresses without accepting shell syntax", () => {
  for (const name of ["agents", "work-user", "_worker", "a1"]) assert.equal(accountName(name), name);
  for (const name of ["root", "", "-flag", "Root", "two words", "../user", "$(id)", "a\nb", "x".repeat(32)]) assert.throws(() => accountName(name));
  assert.equal(ipAddress("::ffff:100.100.0.2"), invited);
  assert.equal(ipAddress("FD7A:115C:A1E0:0:0:0:0:2"), "fd7a:115c:a1e0::2");
  for (const value of [local, "100.64.0.1", "100.127.255.255", "fd7a:115c:a1e0::1"]) assert.equal(tailnetAddress(value), value);
  for (const value of ["0.0.0.0", "127.0.0.1", "::", "::1", "192.168.0.1", "100.63.255.255", "100.128.0.1", "fd7a:115c:a1e1::1", "fe80::1%eth0", "host.example", "100.100.0.1\n"]) assert.equal(tailnetAddress(value), null);
});

test("selects exactly the device ID, owned bind address and compatible remote family", () => {
  const status = { BackendState: "Running", Self: { TailscaleIPs: [local] }, Peer: { first: { ID: "chosen", TailscaleIPs: [invited] } } };
  assert.deepEqual(invitationDevice(status, "chosen"), { device: "chosen", bindAddress: local, addresses: [invited], address: invited });
  assert.throws(() => invitationDevice(status, "first"));
  assert.throws(() => invitationDevice({ ...status, BackendState: "Stopped" }, "chosen"));
  assert.throws(() => invitationDevice({ ...status, Self: { TailscaleIPs: ["127.0.0.1"] } }, "chosen"));
  assert.throws(() => invitationDevice({ ...status, Self: { TailscaleIPs: [invited] } }, "chosen"));
  assert.throws(() => invitationDevice({ ...status, Self: { TailscaleIPs: ["fd7a:115c:a1e0::1"] } }, "chosen"));
});

test("listener rejects unsafe bind/peer addresses and an unbounded lifetime before opening a socket", async () => {
  const factory = () => assert.fail("An invalid listener must not open a socket.");
  for (const bindAddress of ["0.0.0.0", "::", "127.0.0.1", "localhost", "192.168.1.1"]) await assert.rejects(listenJoin({ ...settings, bindAddress }, { factory }));
  for (const addresses of [[], [local], ["127.0.0.1"], [invited, "invalid"]]) await assert.rejects(listenJoin({ ...settings, addresses }, { factory }));
  for (const ttl of [0, -1, Infinity, INVITATION_MS + 1]) await assert.rejects(listenJoin({ ...settings, ttl }, { factory }));
});

test("wrong device is disconnected even with the code; forwarded headers cannot change it", async t => {
  const w = await world(t);
  // macOS need not have a 127.0.0.2 alias; map the peer on the accepted real socket.
  w.setPeerAddress("100.100.0.3");
  await assert.rejects(w.send({ headers: { "X-Forwarded-For": invited } }), /hang up|ECONNRESET/);
  w.setPeerAddress(invited);
  assert.equal((await w.send()).status, 200);
});

test("wrong code, methods and nonexact paths reveal no script and do not consume it", async t => {
  const w = await world(t);
  const wrongCode = (w.invitation.code[0] === "0" ? "1" : "0") + w.invitation.code.slice(1);
  assert.equal((await w.send({ path: `/join/${wrongCode}` })).status, 404);
  for (const path of ["/", "/join/short", `/join/${w.invitation.code}?x=1`, `/join/${w.invitation.code}/`, `/join/%61${w.invitation.code.slice(1)}`]) assert.equal((await w.send({ path })).status, 404);
  for (const method of ["HEAD", "POST", "PUT", "DELETE"]) assert.equal((await w.send({ method })).status, 405);
  const first = await w.send(); assert.equal(first.status, 200);
  assert.equal(first.headers["cache-control"], "no-store");
  assert.equal((await w.send()).status, 200);
});

test("a second download keeps the answer secret so the first script can finish", async t => {
  const w = await world(t);
  await w.send(); const previous = w.secret();
  await w.send(); assert(w.secret() === previous, "The outstanding answer must remain usable");
  assert.equal((await w.post(receipt, w.invitation.code)).status, 403);
  assert.equal((await w.send({ path: "/joined", method: "POST", body: receipt, headers: { Authorization: w.secret() } })).status, 403);
  assert.equal((await w.post(receipt, previous)).status, 200);
});

test("valid callback after serving returns the pinned public keys and closes permanently", async t => {
  const w = await world(t);
  assert.equal((await w.post(receipt)).status, 403);
  assert.equal((await w.send()).status, 200);
  assert.equal((await w.post(receipt)).status, 200);
  assert.deepEqual(await w.invitation.done, { state: "joined", receipt: { account: "agents", created: true, hostKeys: [publicKey] } });
  await assert.rejects(w.send(), /ECONNREFUSED|ECONNRESET|hang up/);
});

test("malformed, wrong-account and oversized receipts cannot complete the invitation", async t => {
  const w = await world(t, { account: "worker", existingAccount: true });
  await w.send();
  for (const body of [receipt, `worker\ncreated\n${publicKey}\n`, "worker\nexisting\n", `worker\nexisting\ncommand=bad ${publicKey}\n`, `worker\nexisting\n${publicKey}\n\n`]) assert.equal((await w.post(body)).status, 400);
  assert.equal((await w.post("x".repeat(RECEIPT_LIMIT + 1))).status, 413);
  assert.equal((await w.send({ path: "/joined", method: "POST", body: receipt, headers: { "Content-Type": "application/json" } })).status, 400);
  assert.equal((await w.post(`worker\nexisting\n${publicKey}\n`)).status, 200);
  assert.equal((await w.invitation.done).receipt.created, false);
});

test("rejects GET bodies, expectations, chunked bodies and giant headers", async t => {
  const w = await world(t);
  assert.equal((await w.send({ body: "body" })).status, 400);
  assert.equal((await w.send({ headers: { Expect: "100-continue" } })).status, 417);
  assert.equal((await w.send({ headers: { "Transfer-Encoding": "chunked" } })).status, 400);
  await assert.rejects(w.send({ headers: { "X-Large": "x".repeat(8192) } }), /hang up|ECONNRESET/);
  assert.equal((await w.send()).status, 200);
});

test("bounded rate rejects further requests without an unbounded per-address map", async t => {
  const w = await world(t);
  for (let i = 0; i < 60; i++) assert.equal((await w.send({ path: "/not-found" })).status, 404);
  assert.equal((await w.send()).status, 429);
});

test("expiry closes the listener and every outstanding connection", async t => {
  const w = await world(t, { ttl: 120 });
  const socket = connect({ host: "127.0.0.1", port: w.port });
  const closed = new Promise(resolve => { socket.on("error", () => {}); socket.once("close", resolve); });
  socket.write("GET / HTTP/1.1\r\n");
  assert.deepEqual(await w.invitation.done, { state: "expired" });
  await closed;
  await assert.rejects(w.send(), /ECONNREFUSED|ECONNRESET|hang up/);
});

test("cancel is terminal before or after serving and resolves only once", async t => {
  for (const serve of [false, true]) {
    const w = await world(t);
    if (serve) await w.send();
    w.invitation.cancel(); w.invitation.cancel();
    assert.deepEqual(await w.invitation.done, { state: "failed" });
    await assert.rejects(w.send(), /ECONNREFUSED|ECONNRESET|hang up/);
  }
});

test("script construction failures close the bound listener without echoing exception text", async t => {
  const w = await world(t, { script: () => { throw new Error("private fixture detail"); } });
  const response = await w.send();
  assert.equal(response.status, 500);
  assert.equal(response.body, "Could not prepare the invitation script.\n");
  assert.deepEqual(await w.invitation.done, { state: "failed" });
});

test("receipt parsing strips comments, deduplicates keys and rejects injected options or malformed wire data", () => {
  assert.equal(hostPublicKey(`${publicKey} fixture comment`), publicKey);
  assert.deepEqual(joinReceipt(`agents\ncreated\n${publicKey}\n${publicKey} another comment\n`, "agents", false).hostKeys, [publicKey]);
  const rsa = `ssh-rsa ${wire("ssh-rsa", Buffer.from([1, 0, 1]), Buffer.alloc(257, 1))}`;
  const ec = `ecdsa-sha2-nistp256 ${wire("ecdsa-sha2-nistp256", "nistp256", Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]))}`;
  assert.equal(hostPublicKey(rsa), rsa); assert.equal(hostPublicKey(ec), ec);
  for (const line of [`command=x ${publicKey}`, `${publicKey}\nextra`, `ssh-rsa ${wire("ssh-ed25519", Buffer.alloc(32))}`, `ssh-ed25519 ${wire("ssh-ed25519", Buffer.alloc(31))}`, "ssh-ed25519 !!!!", "ssh-ed25519 AAAAAA==", `ssh-ed25519 ${wire("ssh-ed25519", Buffer.alloc(32))}=`]) assert.throws(() => hostPublicKey(line));
});

test("script preview is exactly the served script with placeholders and starts no invitation", async t => {
  const { joinScript, previewJoinScript } = await import("../../lib/machine-join/script.mjs");
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { shellQuote } = await import("../../bin/crew/core.mjs");
  for (const account of [undefined, "worker"]) {
    let credentials;
    const w = await world(t, { script: params => {
      credentials = params;
      return joinScript({ ...params, account, existingAccount: account !== undefined, address: invited, publicKey });
    } });
    const served = await w.send(); assert.equal(served.status, 200);
    const expected = served.body.replaceAll(shellQuote(invited), shellQuote("<invited-machine-address>")).replaceAll(shellQuote(publicKey), shellQuote("<machine-public-key>"))
      .replaceAll(shellQuote(credentials.origin), shellQuote("<invitation-origin>")).replaceAll(shellQuote(credentials.replySecret), shellQuote("<answer-secret>"));
    const args = [fileURLToPath(new URL("../../bin/machine.mjs", import.meta.url)), "script", "--json", ...(account ? ["--account", account] : [])];
    const cli = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 5000 });
    assert.equal(cli.status, 0, cli.stderr); assert.equal(cli.stdout.trim().split("\n").length, 1);
    const result = JSON.parse(cli.stdout); assert.equal(result.ok, true); assert.equal(result.script, expected);
    assert.equal(previewJoinScript({ account }), expected);
    for (const value of [local, invited, publicKey, credentials.replySecret]) assert(!result.script.includes(value));
    assert(!/@@[A-Z_]+@@/.test(result.script));
    assert.equal(spawnSync("sh", ["-n"], { input: result.script, timeout: 5000 }).status, 0);
  }
  assert.throws(() => previewJoinScript({ account: "root" }), /ordinary account/);
});
