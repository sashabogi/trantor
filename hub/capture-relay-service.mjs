import { z } from "zod";
import { captureKey } from "./capture-keys.mjs";

const ticket = z.object({ id: z.string().refine(id => !!captureKey(`capture:${id}`)), title: z.string().min(1),
  text: z.string().min(1).max(256 * 1024), revision: z.string().min(1) });
const sessionId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/);
const session = z.object({
  id: sessionId, title: z.string(),
  project: z.string().min(1).nullable(), recorded_by: z.object({ name: z.string().min(1), email: z.string().optional() }).optional(),
});
const handoff = z.object({ session, tickets: z.array(ticket).min(1),
  bundle_url: z.string().url().max(1024).refine(url => /^https?:\/\//.test(url)), machine: z.string().optional() });
const receipt = z.object({ project: z.string().nullable(), tickets: z.record(z.string(), z.object({
  card: z.number().int().nullable(), intake: z.number().int().optional(), state: z.enum(["pending", "done"]),
})), message: z.object({ id: z.number().int().nullable(), state: z.enum(["pending", "done"]) }).optional() });
const status = z.object({ tickets: z.array(z.object({ status: z.string().nullable(), live: z.string().nullable().optional(), done_at: z.string().nullable().optional() })) });
const sessions = z.object({ sessions: z.array(z.object({ id: sessionId, receipt, status: status.optional() })) });
const pending = z.object({ sessions: z.array(z.object({ id: sessionId })) });

// These routes are the slice-1 mock contract until the Capture service contract is pinned.
export function createCaptureRelayService({ serviceUrl, key, relayId, now = Date.now, fetcher = fetch }) {
  const base = new URL(serviceUrl);
  if (!/^https?:$/.test(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error("invalid Capture service URL");
  base.pathname = base.pathname.replace(/\/?$/, "/");
  async function call(path, method, payload, signal) {
    const options = { method, signal, redirect: "error", headers: { authorization: `Bearer relay:${key}` } };
    if (payload !== undefined) {
      options.headers["content-type"] = "application/json";
      options.body = JSON.stringify(payload);
    }
    const response = await fetcher(new URL(path, base), options);
    if (method === "POST" && path.endsWith("/handoff/claim") && response.status === 409) return null;
    if (!response.ok) throw new Error(`Capture service HTTP ${response.status}`);
    if (response.status === 204) return null;
    return response.json();
  }
  const path = id => `sessions/${encodeURIComponent(id)}`;
  return {
    heartbeat: signal => call("relay/heartbeat", "PUT", { relay: relayId, at: new Date(now()).toISOString() }, signal),
    pending: async signal => pending.parse(await call("sessions?handoff=pending", "GET", undefined, signal)).sessions,
    async claim(id, signal) {
      const result = await call(`${path(id)}/handoff/claim`, "POST", { relay: relayId, stale_after_ms: 300_000 }, signal);
      if (result === null) return null;
      const claimed = handoff.parse(result);
      if (claimed.session.id !== id || claimed.tickets.some(row => !row.id.startsWith(`${id}/`))) throw new Error("session mismatch");
      return claimed;
    },
    complete: (id, document, signal) => call(`${path(id)}/handoff`, "PUT", document, signal),
    sessions: async signal => sessions.parse(await call("sessions?handoff=done", "GET", undefined, signal)).sessions,
    status: (id, document, signal) => call(`${path(id)}/status`, "PUT", document, signal),
  };
}
