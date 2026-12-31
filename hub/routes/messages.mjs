import { keeperMode } from "../machine-keeper.mjs";
import { sendCaptureMessage, sendMessage } from "../send-message.mjs";
import { redirectRequest } from "../request-redirect.mjs";
import { projectOrchestrator } from "../project-lead.mjs";
import { routeContractTransfer } from "./contract-transfer.mjs";
import { setTimeout, setInterval, clearInterval } from "node:timers";

// #14765: a parked long poll is a live seat; refresh lastSeen while it waits, under the 90 s seat TTL.
const POLL_TOUCH_MS = Math.max(1000, Number(process.env.RELAY_POLL_TOUCH_MS) || 30_000);

// Work under a lease must let go of it before it waits (hub/orchestrator-leases.mjs).
function answerOnceStored({ res, ctx, auth }, result, repeatable) {
  const answer = async () => { const { code, payload } = await onceStored(ctx, result, repeatable); return ctx.json(res, code, payload); };
  if (!auth?.afterLease || result.code !== 200 || !result.lasting) return answer();
  auth.afterLease.push(answer);
  return true;
}

// Everything that is not lasting keeps its fast answer and is saved with the next tick.
// A client from before request ids makes a second message when it tries again, so it never hears an error for one
// that has been delivered. It gets the answer it always got, sooner than the shortest time such a client waits (5 s).
async function onceStored(ctx, result, repeatable) {
  if (result.code !== 200 || !result.lasting) return result;
  try { await ctx.stored(repeatable ? {} : { limitMs: 2000 }); return result; }
  catch (error) {
    if (!repeatable) return { code: 200, payload: { ...result.payload, saved: false } };
    process.stderr.write(`[trantor] message ${result.payload.id} is not saved yet: ${error.message}\n`);
    return { code: 503, payload: { id: result.payload.id, saved: false,
      error: "The hub has this message but could not save it yet, and keeps trying. Send it again only with the same requestId, otherwise it arrives twice." } };
  }
}

export async function routeMessages({ req, res, q, P, auth, ctx }) {
  if (await routeContractTransfer({ req, res, q, P, auth, ctx })) return true;
  const { state, body, json, touch, markDelivered, contractsFor, CONTRACT_WINDOW_MS } = ctx;
    if (req.method === "POST" && P === "/requests/redirect") {
      const result = redirectRequest(ctx, auth, await body(req));
      return json(res, result.code, result.payload);
    }
    if (req.method === "POST" && (P === "/send" || P === "/capture/reply" || P === "/capture/ask" || P === "/requests/answer")) {
      const b = await body(req);
      if (P !== "/send" && P !== "/requests/answer" && ctx.leases?.policies.has(ctx.canon(b.project))) {
        const project = ctx.canon(b.project);
        auth.captureHolder = projectOrchestrator(ctx, project).session;
      }
      const result = P === "/send" ? sendMessage(ctx, auth, b) : sendCaptureMessage(ctx, auth, b, P === "/capture/ask", P === "/requests/answer");
      return answerOnceStored({ res, ctx, auth }, result, b.requestId !== undefined);
    }
    // ---- /contracts: what this session dispatched and has not been answered on ----------------
    // Open contracts carry the assignee's presence — the actionable half of "still waiting" is
    // whether anyone is on the other end. /delivered lets a HUMAN endpoint (the app peeks, never
    // steals) record delivery explicitly, so duty stops escalating mail the human already read.
    if (req.method === "POST" && P === "/delivered") {
      const b = await body(req);
      const session = String(b.session || "");
      if (!session) return json(res, 400, { error: "session required" });
      if (auth?.identity && String(auth.identity.name || "") !== session) {
        return json(res, 403, { error: "session must match signer" });
      }
      touch(session, undefined, undefined, undefined, auth);
      markDelivered(session, Number(b.upTo || 0));
      return json(res, 200, { ok: true, deliveredUpTo: state.peers[session]?.deliveredUpTo || 0 });
    }

    if (req.method === "GET" && P === "/contracts") {
      const session = String(q.session || "");
      if (!session) return json(res, 400, { error: "session required" });
      const windowMs = Math.max(60000, Number(q.windowMs || CONTRACT_WINDOW_MS));
      const rawOverdue = q.overdueMs === undefined || q.overdueMs === "" ? null : Number(q.overdueMs);
      const overdueMs = Number.isFinite(rawOverdue) ? Math.max(0, rawOverdue) : null;
      const all = contractsFor(session, { project: String(q.project || ""), windowMs, overdueMs });
      const by = (d) => all.filter(c => c.disposition === d).length;
      // Abandoned/superseded/ack contracts leave `contracts` and ride in their own keys (#7079).
      // Not cosmetic: a session's hooks are PINNED at session start, so an older stop hook filters
      // this array with its own predicate and would keep blocking on rows the hub already settled —
      // splitting them out fixes every running session the moment the hub redeploys.
      const out = all.filter(c => c.disposition !== "abandoned" && c.disposition !== "superseded" && c.disposition !== "ack");
      return json(res, 200, {
        session, contracts: out, abandonedContracts: all.filter(c => c.disposition === "abandoned"),
        supersededContracts: all.filter(c => c.disposition === "superseded"),
        ackContracts: all.filter(c => c.disposition === "ack"),
        open: out.filter(c => !c.answered).length,
        waiting: by("waiting"), stalled: by("stalled"), abandoned: by("abandoned"),
        superseded: by("superseded"), ack: by("ack"), answered: by("answered"),
      });
    }

  return routeDelivery({ req, res, q, P, auth, ctx });
}

function routeDelivery({ req, res, q, P, auth, ctx }) {
  const { state, json, touch, markDelivered, canUseInboxSession, inboxWindow,
    deliverable, inboxReadable, inboxResponse, now } = ctx;
    if (req.method === "GET" && P === "/inbox") {
      if (!canUseInboxSession(auth, q.session)) return json(res, 403, { error: "forbidden" });
      touch(q.session, undefined, undefined, undefined, auth); const window = inboxWindow(q.since);
      const { since, rewound } = window;
      const msgs = state.messages.filter(m => (m.id > since || (m.transferSeq || 0) > since) && deliverable(m, q.session) && inboxReadable(auth, m, q.session));
      const cursor = msgs.length ? Math.max(...msgs.map(m => Math.max(m.id, m.transferSeq || 0))) : since;
      const prevDelivered = Number(state.peers[q.session]?.deliveredUpTo || 0);
      // peek=1 -> LOOK without claiming delivery. The Stop hook has to ask "is anything waiting?" before
      // it knows whether it will surface it (it may be on its second pass, where it must let the stop
      // through). Advancing the ledger on a peek would tell the deferred waker the message had been
      // delivered when nobody ever saw it — a silent hole exactly where this feature is supposed to help.
      if (q.peek !== "1" && !auth?.superseded) markDelivered(q.session, cursor);
      // superseded (instance-keys contract): a baton twin that lost the claim learns it HERE, via
      // its own read — its hooks turn this into a stand-down note for the model. Never a block.
      const result = inboxResponse(auth, msgs, cursor, rewound, prevDelivered);
      if (q.retirement === "1" && q.peek === "1") result.openContract = ctx.seatHasOpenContract(q.session);
      return json(res, 200, result);
    }
    if (req.method === "GET" && P === "/poll") {
      if (!canUseInboxSession(auth, q.session)) return json(res, 403, { error: "forbidden" });
      touch(q.session, undefined, undefined, undefined, auth); const window = inboxWindow(q.since);
      const { since, rewound } = window;
      if (rewound) {
        markDelivered(q.session, window.tip);
        return json(res, 200, inboxResponse(auth, [], window.tip, true));
      }
      const waitMs = Math.min(Number(q.wait || 25), 290) * 1000;   // allow long idle-park
      const deadline = now() + waitMs;
      let settled = false;
      let touchedAt = now();
      const tick = () => {
        if (settled || res.headersSent || res.writableEnded || res.destroyed) {
          settled = true;
          return;
        }
        if (now() - touchedAt >= POLL_TOUCH_MS) { touchedAt = now(); touch(q.session, undefined, undefined, undefined, auth); }
        const msgs = state.messages.filter(m => (m.id > since || (m.transferSeq || 0) > since) && deliverable(m, q.session) && inboxReadable(auth, m, q.session));
        if (msgs.length || now() >= deadline) { settled = true; touch(q.session, undefined, undefined, undefined, auth); const cursor = msgs.length ? Math.max(...msgs.map(m => Math.max(m.id, m.transferSeq || 0))) : since; markDelivered(q.session, cursor); return json(res, 200, inboxResponse(auth, msgs, cursor)); }
        setTimeout(tick, 300);
      };
      tick();
      return true;
    }
  return routeMessageViews({ req, res, q, P, auth, ctx });
}

function routeMessageViews({ req, res, q, P, auth, ctx }) {
  const { state, json, touch, inboxReadable, canRead, streams, filterReadable,
    AUTH_MODE, PEER_TTL_MS, now, persistHealth, turnTelemetry, PUBLIC_URL, duty } = ctx;
    if (req.method === "GET" && P === "/stream") {                 // SSE — true push, no polling
      const session = q.session || "all";
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "connection": "keep-alive", "access-control-allow-origin": "*" });
      res.write(`: connected as ${session}\n\n`);
      touch(session, q.status, undefined, undefined, auth);
      // events=1 opts this stream into the unified log as NAMED "ev" frames (see pushEventToStreams).
      // Existing consumers omit it and keep receiving bus messages on the default channel only.
      // #12112: a stream carries only what its signer may read, by the same checks /inbox and /events
      // apply, so a key scoped to one project never sees another project's messages or events live.
      const entry = {
        session, res, events: q.events === "1", personFeed: q.audience === "person",
        readsMessage: m => inboxReadable(auth, m, session),
        readsEvent: ev => ev.type === "live.settings"
          ? ctx.AUTH_MODE === "off" || !!auth?.identity?.scopes?.some(scope => ctx.scopeAllows(auth.identity, scope.project, "read"))
          : ev.type === "history.requested"
          ? auth?.identity?.name === ev.host && ctx.scopeAllows(auth.identity, ev.project, "owner")
          : canRead(auth, ev.project || ""),
      };
      streams.push(entry);
      const ka = setInterval(() => {
        if (res.writableEnded || res.destroyed) return;
        try { res.write(": ka\n\n"); touch(session, undefined, undefined, undefined, auth); } catch {}
      }, 20000);
      req.on("close", () => { clearInterval(ka); const i = streams.indexOf(entry); if (i >= 0) streams.splice(i, 1); });
      return true;
    }
    if (req.method === "GET" && P === "/recent") {   // god-view: last N messages, for the dashboard feed
      const n = Math.min(Number(q.limit || 50), 200);
      return json(res, 200, { messages: filterReadable(auth, state.messages, m => m.project || "").slice(-n) });
    }
    if (req.method === "GET" && (P === "/" || P === "/ui")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); return res.end("<h1>Trantor</h1><p>The dashboard is the Trantor desktop app.</p>");
    }
    // #8723: the count is a listing in aggregate — memory rows (past PEER_TTL_MS) never count.
    if (P === "/health") return json(res, 200, { ok: true, authMode: AUTH_MODE, peers: Object.values(state.peers).filter(v => (v.lastSeen || 0) >= now() - PEER_TTL_MS).length, messages: state.messages.length, streams: streams.length,
      persist: persistHealth.view(),
      sendIds: true,   // a runner repeats a message only to a hub that says this
      // #19113 (the #19280 redesign): the keeper mode is stated here, in an answer that needs no
      // identity. A client reads it once per command: anything missing, unreadable, slow or "off"
      // runs its pre-keeper path unchanged.
      keeperMode: keeperMode(),
      telemetry: turnTelemetry.health(),
      // v1.4: the public front door, empty when RELAY_PUBLIC_URL is unset — pairing hands it out.
      publicUrl: PUBLIC_URL,
      // #5686: duty liveness rides /health so the app's Home strip and doctor read one truth.
      duty: { ...duty.dutyLiveness(), darkSinceMs: duty.darkSince ? now() - duty.darkSince : 0, queuedEscalations: duty.dutyQueuedEscalations() } });
    return false;
}
