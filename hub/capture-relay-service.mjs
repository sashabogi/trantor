import { z } from "zod";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import { validateCapture } from "../lib/capture/bundle.mjs";
import { networkError, noteCall, serviceFailure } from "./capture-relay-failures.mjs";
import { captureKey } from "./capture-keys.mjs";

const sessionId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const receipt = z.object({ project: z.string().nullable(), tickets: z.record(z.string(), z.object({
  card: z.number().int().nullable(), intake: z.number().int().nullable().optional(), state: z.enum(["pending", "done"]),
})), message: z.object({ id: z.number().int().nullable(), state: z.enum(["pending", "done"]) }).optional() });
const status = z.record(z.string(), z.unknown());
const handoff = z.object({ session_id: sessionId, project: z.string().nullable(), state: z.enum(["requested", "relaying", "done", "failed"]),
  claimed_at: z.string().nullable().optional(), receipt: receipt.nullable().optional(), status: status.nullable().optional() });
const listing = z.object({ handoffs: z.array(handoff) });
const manifest = z.object({ schema: z.literal(1), session_id: sessionId,
  files: z.array(z.object({ path: z.string(), size: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/i) })) });
const CLAIM_MS = 300_000;
const CLAIM = "v1/sessions/{id}/handoff/claim";
const author = z.object({ id: z.string(), display_name: z.string() });
const reply = z.object({ key: z.string().regex(/^[A-Za-z0-9-]{8,64}$/), text: z.string().max(4000), by: author,
  state: z.literal("pending"), kind: z.string().optional() });
const ticketReplies = z.object({ replies: z.array(reply.extend({ ticket: z.string().regex(/^[A-Za-z0-9_-]{1,64}\/[^/]+$/) })) });
const requestReplies = z.object({ replies: z.array(reply.extend({ request: z.string(), project: z.string(), card: z.number().int().positive(),
  to: z.object({ id: z.string(), name: z.string() }).nullable().optional(),
}).refine(row => row.request === `${row.project}#${row.card}`, "request target mismatch")) });
const draftingKeys = new Set(["windows", "condensing_step_reached", "overflow", "calls", "retries", "ms"]);

export function createCaptureRelayService({ serviceUrl, key, version, now = Date.now, fetcher = fetch, timeoutMs = 10_000 }) {
  const base = new URL(serviceUrl);
  if (!/^https?:$/.test(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error("invalid Capture service URL");
  base.pathname = base.pathname.replace(/\/?$/, "/");
  const claims = new Map();
  // A route is a template: its braces take ids and keys, which a log line must never carry.
  const address = (route, values) => route.replace(/\{(\w+)\}/g, (_, name) => encodeURIComponent(values[name]).replace(/%2F/g, "/"));
  async function call(method, route, values, payload, signal, text = false) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.throwIfAborted();
    signal.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, timeoutMs);
    noteCall(signal, `${method} ${route}`);
    try {
      const options = { method, signal: controller.signal, redirect: "error", headers: { authorization: `Bearer relay:${key}` } };
      if (payload !== undefined) {
        options.headers["content-type"] = "application/json";
        options.body = JSON.stringify(payload);
      }
      let response;
      try { response = await fetcher(new URL(address(route, values), base), options); }
      catch (error) {
        if (signal.aborted) throw error;
        throw serviceFailure(method, route, controller.signal.aborted ? `no answer within ${timeoutMs} ms` : networkError(error));
      }
      if (method === "POST" && route === CLAIM && response.status === 409) return null;
      if (!response.ok) throw serviceFailure(method, route, `HTTP ${response.status}`);
      if (response.status === 204) return null;
      try { return await (text ? response.text() : response.json()); }
      catch (error) {
        if (signal.aborted || error instanceof SyntaxError) throw error;
        throw serviceFailure(method, route, controller.signal.aborted ? `no answer within ${timeoutMs} ms` : "incomplete answer");
      }
    } finally { clearTimeout(timeout); signal.removeEventListener("abort", abort); }
  }
  const path = id => `v1/sessions/${encodeURIComponent(id)}`;
  const getList = async (state, signal) => listing.parse(await call("GET", `v1/handoffs?state=${state}`, {}, undefined, signal)).handoffs;

  async function load(row, signal) {
    const id = row.session_id;
    const bundleUrl = new URL(`${path(id)}/manifest`, base).href;
    const index = manifest.parse(await call("GET", "v1/sessions/{id}/manifest", { id }, undefined, signal));
    if (index.session_id !== id) throw new Error("manifest session mismatch");
    const files = new Map(index.files.map(file => [file.path, file]));
    if (files.size !== index.files.length) throw new Error("duplicate manifest path");
    async function read(name) {
      const entry = files.get(name);
      if (!entry) throw new Error("missing Capture metadata");
      const text = await call("GET", "v1/sessions/{id}/files/{file}", { id, file: name }, undefined, signal, true);
      if (Buffer.byteLength(text) !== entry.size || createHash("sha256").update(text).digest("hex") !== entry.sha256.toLowerCase()) throw new Error("Capture metadata differs from manifest");
      return text;
    }
    const session = JSON.parse(await read("session.json"));
    if (session.id !== id) throw new Error("session target mismatch");
    session.project = row.project;
    for (const name of Object.keys(session.stats?.drafting ?? {})) if (!draftingKeys.has(name)) delete session.stats.drafting[name];
    validateCapture(session, "session");
    const lines = async (name, kind) => (await read(name)).split(/\r?\n/).filter(line => line.trim()).map(line => validateCapture(JSON.parse(line), kind));
    const timeline = await lines("timeline.jsonl", "event");
    const transcript = await lines("transcript.jsonl", "transcriptSegment");
    const citations = { timeline: new Set(timeline.map(event => event.id)), transcript: new Set(transcript.map(segment => segment.id)) };
    const deleted = new Set(timeline.filter(event => event.kind === "shot_deleted").map(event => event.for));
    const deletedFiles = new Set(timeline.filter(event => event.kind === "shot" && deleted.has(event.id)).map(event => event.file));
    const tickets = [];
    for (const name of [...files.keys()].filter(name => /^tickets\/[^/]+\.md$/.test(name)).sort()) {
      const text = await read(name);
      if (text.length > 256 * 1024) throw new Error("ticket text exceeds hub limit");
      const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
      if (!match) throw new Error("ticket front matter required");
      const ticket = validateCapture({ ...parse(match[1]), body: match[2] }, "ticket");
      if (!captureKey(`capture:${ticket.id}`) || !ticket.id.startsWith(`${id}/`) || ticket.id.split("/").length !== 2) throw new Error("ticket session mismatch");
      for (const cite of ticket.cites) if (!citations[cite.src].has(cite.id)) throw new Error("missing ticket citation");
      for (const shot of ticket.shots) if (!files.has(shot) || deletedFiles.has(shot)) throw new Error("missing or deleted ticket screenshot");
      tickets.push({ id: ticket.id, title: ticket.title, text, revision: createHash("sha256").update(text).digest("hex") });
    }
    if (!tickets.length || new Set(tickets.map(ticket => ticket.id)).size !== tickets.length) throw new Error("missing or duplicate tickets");
    return { session, tickets, bundle_url: bundleUrl };
  }

  return {
    heartbeat: signal => call("PUT", "v1/relay/heartbeat", {}, { name: "hub", version }, signal),
    async pending(signal) {
      const requested = await getList("requested", signal);
      const relaying = await getList("relaying", signal);
      const present = new Map([...requested, ...relaying].map(row => [row.session_id, row]));
      for (const [id, held] of claims) if (present.get(id)?.claimed_at !== held.claimed_at) claims.delete(id);
      return [...requested, ...relaying.filter(row => claims.has(row.session_id) || row.claimed_at == null || now() - Date.parse(row.claimed_at) >= CLAIM_MS)]
        .map(row => ({ id: row.session_id }));
    },
    async claim(id, signal) {
      let row = claims.get(id);
      if (!row || now() - Date.parse(row.claimed_at) >= CLAIM_MS) {
        const result = await call("POST", CLAIM, { id }, {}, signal);
        if (result === null) { claims.delete(id); return null; }
        row = z.object({ handoff }).parse(result).handoff;
        if (row.session_id !== id || row.state !== "relaying" || !Number.isFinite(Date.parse(row.claimed_at))) throw new Error("invalid claim");
        claims.set(id, row);
      }
      return load(row, signal);
    },
    async complete(id, document, signal) {
      const result = await call("PUT", "v1/sessions/{id}/handoff/result", { id }, { state: "done", receipt: document, error: null }, signal);
      claims.delete(id);
      return result;
    },
    async failHandoff(id, error, signal) {
      const result = await call("PUT", "v1/sessions/{id}/handoff/result", { id }, { state: "failed", receipt: null, error: error.slice(0, 4000) }, signal);
      claims.delete(id);
      return result;
    },
    sessions: async signal => (await getList("done", signal)).filter(row => row.receipt).map(row => ({ id: row.session_id, receipt: row.receipt, status: row.status })),
    status: (id, document, signal) => call("PUT", "v1/sessions/{id}/handoff/status", { id }, { status: document }, signal),
    handoff: async (id, signal) => z.object({ handoff }).parse(await call("GET", "v1/sessions/{id}/handoff", { id: sessionId.parse(id) }, undefined, signal)).handoff,
    ticketReplies: async signal => ticketReplies.parse(await call("GET", "v1/handoff-replies?state=pending", {}, undefined, signal)).replies,
    requestReplies: async signal => requestReplies.parse(await call("GET", "v1/request-replies?state=pending", {}, undefined, signal)).replies,
    ticketReplyResult: (key, result, signal) => call("PUT", "v1/handoff-replies/{key}/result", { key }, result, signal),
    requestReplyResult: (key, result, signal) => call("PUT", "v1/request-replies/{key}/result", { key }, result, signal),
    roster: signal => call("GET", "v1/people", {}, undefined, signal, true),
    putRequest: (id, entry, signal) => call("PUT", "v1/requests/{id}", { id }, entry, signal),
  };
}
