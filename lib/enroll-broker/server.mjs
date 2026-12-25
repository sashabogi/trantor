// The enrolment service: holds the owner's key and answers one request per connection on a Unix socket.
// Node can't ask the kernel who is calling. Who may connect is decided by the folder's and the socket's owner and group.
import { chmodSync, existsSync, lstatSync, statSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { dirname } from "node:path";
import { askBroker } from "./client.mjs";
import { createIssuer } from "./issue.mjs";
import { Refusal } from "./rules.mjs";

const REQUEST_BYTES = 4096, CONNECTIONS = 32, REQUEST_MS = 3000;

/// The first line a client sends. Null when it hung up without a word.
function firstLine(client, limitMs) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let bytes = 0;
    const done = (settle, value) => { clearTimeout(timer); client.removeAllListeners("data"); client.resume(); settle(value); };
    // Counts from the start, so a client that sends a byte now and then gains nothing.
    const timer = setTimeout(() => done(reject, new Refusal("too-slow", "the request took too long")), limitMs);
    client.on("data", chunk => {
      const end = chunk.indexOf(10);
      const part = end < 0 ? chunk : chunk.subarray(0, end);
      bytes += part.length;
      if (bytes > REQUEST_BYTES) return done(reject, new Refusal("too-large", "the request is too large"));
      parts.push(part);
      if (end >= 0) done(resolve, Buffer.concat(parts).toString("utf8"));
    });
    client.once("end", () => done(resolve, bytes ? Buffer.concat(parts).toString("utf8") : null));
    client.once("close", () => done(resolve, null));
  });
}

function parse(line) {
  let input = null;
  try { input = JSON.parse(line); } catch {}
  if (input === null) throw new Refusal("bad-request", "send one line of JSON");
  return input;
}

async function answer(line, issuer, log) {
  try {
    const input = parse(line);
    if (Object.hasOwn(input, "status")) return { ok: true, projects: issuer.projects };
    const { name, pubkey, token, expiresAt } = await issuer.enroll(input);
    log(`issued ${name} to ${pubkey.slice(0, 16)}`);
    return { ok: true, token, expiresAt };
  } catch (error) {
    // The caller's own text stays out of the log, and a message nobody planned stays out of the answer.
    const refusal = error instanceof Refusal ? error : new Refusal("failed", "the service could not do this");
    log(refusal === error ? `refused: ${refusal.code}` : `failed: ${error.name} ${error.code || ""}`);
    return { ok: false, code: refusal.code, error: refusal.message };
  }
}

async function serve(client, issuer, { log, limitMs }) {
  client.on("error", () => {});
  let line;
  try { line = await firstLine(client, limitMs); }
  catch (refusal) {
    log("refused: " + refusal.code);
    client.end(JSON.stringify({ ok: false, code: refusal.code, error: refusal.message }) + "\n", () => client.destroy());
    return;
  }
  if (line === null) return client.destroy();
  const reply = await answer(line, issuer, log);
  client.end(JSON.stringify(reply) + "\n", () => client.destroy());
}

async function clearSocket(path) {
  const folder = statSync(dirname(path));
  if (folder.mode & 0o007) throw new Error(`${dirname(path)} is open to other accounts. Set it to 0750, with the seats' group`);
  if (!existsSync(path)) return;
  if (!lstatSync(path).isSocket()) throw new Error(`${path} is there already and is not a socket`);
  if (await askBroker(path, { status: true }, 1000).catch(() => null)) throw new Error(`a service is already listening on ${path}`);
  unlinkSync(path);
}

/// settings: { owner, keys, hubs: { project: url }, seats, socket, state }, plus limits, names and requestMs for tests.
export function createBroker(settings, { log = line => console.log(line) } = {}) {
  const issuer = createIssuer(settings);
  const server = createServer({ allowHalfOpen: true }, client => {
    open.add(client);
    client.once("close", () => open.delete(client));
    serve(client, issuer, { log, limitMs: settings.requestMs || REQUEST_MS });
  });
  const open = new Set();
  server.maxConnections = CONNECTIONS;
  return {
    async listen() {
      await clearSocket(settings.socket);
      await new Promise((resolve, reject) => server.once("error", reject).listen(settings.socket, resolve));
      chmodSync(settings.socket, 0o660);
    },
    connections: () => open.size,
    async close() {
      for (const client of open) client.destroy();
      if (server.listening) await new Promise(resolve => server.close(resolve));
    },
  };
}
