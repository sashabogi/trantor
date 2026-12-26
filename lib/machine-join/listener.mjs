import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { asFunction, asString } from "../decode.mjs";
import { accountName, ipAddress, joinReceipt, tailnetAddress } from "./validate.mjs";

export const INVITATION_MS = 15 * 60_000;
export const RECEIPT_LIMIT = 16 * 1024;
const CONNECTION_LIMIT = 16;
const REQUEST_LIMIT = 60;

function matchesCode(value, code) {
  return asString(value) !== null && value.length === code.length && /^[a-f0-9]+$/.test(value)
    && timingSafeEqual(Buffer.from(value), Buffer.from(code));
}

// The factory is injectable for socket tests; production always binds a validated Tailscale IP.
export async function listenJoin({ bindAddress, addresses, account = "agents", existingAccount = false, script, ttl = INVITATION_MS }, { factory = createServer } = {}) {
  bindAddress = tailnetAddress(bindAddress);
  const allowed = new Set((addresses ?? []).map(tailnetAddress));
  accountName(account);
  if (!bindAddress || !allowed.size || allowed.has(null) || allowed.has(bindAddress)) throw new Error("Bind the invitation to this machine's Tailscale address and choose a different Tailscale device.");
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > INVITATION_MS || !asFunction(script)) throw new Error("Invalid invitation settings.");
  const code = randomBytes(32).toString("hex");
  let accepting = true, timer, replySecret = "";
  let requests = 0, windowStarted = Date.now();
  const sockets = new Set();
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const server = factory({ maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000, connectionsCheckingInterval: 250 });
  server.maxHeadersCount = 24;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(5000, socket => socket.destroy());
  function finish(state, receipt) {
    if (!accepting) return;
    accepting = false;
    replySecret = "";
    clearTimeout(timer);
    server.close(() => resolveDone(receipt ? { state, receipt } : { state }));
    for (const socket of sockets) socket.destroy();
  }
  function reply(res, status, body = "Request refused.\n", callback) {
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Connection: "close" });
    res.end(body, callback);
  }
  server.on("connection", socket => {
    if (!accepting || sockets.size >= CONNECTION_LIMIT || !allowed.has(ipAddress(socket.remoteAddress))) { socket.destroy(); return; }
    sockets.add(socket);
    // An absolute deadline also bounds trickled headers and bodies that never go idle.
    const deadline = setTimeout(() => socket.destroy(), 5000);
    socket.once("close", () => { clearTimeout(deadline); sockets.delete(socket); });
  });
  server.on("clientError", (_error, socket) => socket.destroy());
  server.on("checkContinue", (_req, res) => reply(res, 417));
  server.on("checkExpectation", (_req, res) => reply(res, 417));
  server.on("upgrade", (_req, socket) => socket.destroy());
  server.on("connect", (_req, socket) => socket.destroy());
  server.on("request", (req, res) => {
    if (!accepting || !allowed.has(ipAddress(req.socket.remoteAddress))) { req.socket.destroy(); return; }
    if (Date.now() - windowStarted >= 60_000) { windowStarted = Date.now(); requests = 0; }
    if (++requests > REQUEST_LIMIT) { reply(res, 429); return; }
    const fetch = req.url?.startsWith("/join/");
    if (fetch ? !matchesCode(req.url.slice(6), code) : req.url !== "/joined") { reply(res, 404); return; }
    if (req.headers["content-encoding"] || req.headers["transfer-encoding"]) { reply(res, 400); return; }
    const length = req.headers["content-length"];
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > RECEIPT_LIMIT)) { reply(res, 413); return; }
    if (fetch) {
      if (req.method !== "GET") { reply(res, 405); return; }
      if (Number(length ?? 0) !== 0) { reply(res, 400); return; }
      replySecret ||= randomBytes(32).toString("hex");
      let scriptText;
      try {
        scriptText = script({ replySecret, origin });
        if (asString(scriptText) === null || Buffer.byteLength(scriptText) > 128 * 1024) throw new Error("Invalid invitation script.");
      } catch { reply(res, 500, "Could not prepare the invitation script.\n", () => finish("failed")); return; }
      reply(res, 200, scriptText);
      return;
    }
    if (req.method !== "POST") { reply(res, 405); return; }
    if (req.headers["content-type"] !== "text/plain" || !length) { reply(res, 400); return; }
    const authorization = req.headers.authorization;
    if (!replySecret || !asString(authorization)?.startsWith("Bearer ") || !matchesCode(authorization.slice(7), replySecret)) { reply(res, 403); return; }
    const currentSecret = replySecret;
    const chunks = [];
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > RECEIPT_LIMIT) { req.destroy(); return; }
      chunks.push(chunk);
    });
    req.once("error", () => {});
    req.once("end", () => {
      if (!accepting) return;
      if (currentSecret !== replySecret) { reply(res, 403); return; }
      let receipt;
      try {
        const raw = Buffer.concat(chunks);
        const body = raw.toString("utf8");
        if (!Buffer.from(body).equals(raw)) throw new Error("Invalid receipt encoding.");
        receipt = joinReceipt(body, account, existingAccount);
      } catch { reply(res, 400); return; }
      replySecret = "";
      reply(res, 200, "Joined. You can close this terminal.\n", () => finish("joined", receipt));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: bindAddress, port: 0, ipv6Only: isIP(bindAddress) === 6 }, () => { server.off("error", reject); resolve(); });
  });
  const port = server.address().port;
  const origin = `http://${isIP(bindAddress) === 6 ? `[${bindAddress}]` : bindAddress}:${port}`;
  server.on("error", () => finish("failed"));
  timer = setTimeout(() => finish("expired"), ttl);
  return { code, origin, expiresAt: Date.now() + ttl, done, cancel: () => finish("failed") };
}
