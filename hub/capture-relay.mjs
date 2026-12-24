import { isDeepStrictEqual } from "node:util";
import { callWith, createRelayLog, describeFailure } from "./capture-relay-failures.mjs";

const TICK_MS = 30_000;
const OPEN_MS = 60_000;
const DONE_MS = 600_000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export function statusCadence(status, now) {
  const tickets = Array.isArray(status?.tickets) ? status.tickets : Object.values(status?.tickets ?? {});
  if (!tickets.length || tickets.some(ticket => !ticket.live && !["done", "live"].includes(ticket.status ?? ticket.state))) return OPEN_MS;
  return tickets.some(ticket => !ticket.live && (ticket.status ?? ticket.state) !== "live" &&
    Number.isFinite(Date.parse(ticket.done_at ?? ticket.updated_at)) &&
    now - Date.parse(ticket.done_at ?? ticket.updated_at) < WEEK_MS) ? DONE_MS : Infinity;
}

export function createCaptureRelay({ service, intake, readStatuses, deliverTicket, deliverRequestReply, pushRoster, readRequests,
  now = Date.now, log = console.error,
  enabled = true, disabledReason = "CAPTURE_RELAY_KEY is not set", timeoutMs = 10_000 }) {
  let running = false;
  let stopped = false;
  let timer;
  let announced = false;
  const failures = new Map();
  const checked = new Map();
  const controllers = new Set();
  const replies = new Map();
  const published = new Map();
  let roster;
  let rosterAt = -Infinity;
  let statusAt = -Infinity;
  const relayLog = createRelayLog({ log, now });
  // The signal of the newest call of the failing step, which names the call that has no error of its own.
  let calling;

  async function bounded(action) {
    const controller = new AbortController();
    calling = controller.signal;
    controllers.add(controller);
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await Promise.race([action(controller.signal), new Promise((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(new Error("relay call stopped")), { once: true });
      })]);
    } catch (error) {
      if (controller.signal.aborted) throw Object.assign(new Error("relay call stopped"), { relayGaveUp: true });
      throw error;
    } finally {
      clearTimeout(timeout);
      controllers.delete(controller);
    }
  }

  async function attempt(key, action) {
    if (stopped || now() < (failures.get(key)?.until ?? 0)) return;
    calling = undefined;
    try {
      const result = await action();
      failures.delete(key);
      // A pass held back by its own gate returns false: that is a recovery for nobody.
      if (result !== false && !stopped) relayLog.recovered(key);
      return result;
    } catch (error) {
      const count = (failures.get(key)?.count ?? 0) + 1;
      const base = key.startsWith("status:") ? OPEN_MS : TICK_MS;
      const until = now() + Math.min(DONE_MS, base * 2 ** Math.min(count - 1, 5));
      failures.set(key, { count, until });
      // Service errors can echo authentication headers; the line takes a name and a reason, never a message.
      if (!stopped) relayLog.failed(key, describeFailure(error, { key, timeoutMs, call: callWith(calling) }), until - now());
    }
  }

  async function handoffs() {
    const sessions = await bounded(signal => service.pending(signal));
    for (const session of sessions) {
      await attempt(`handoff:${session.id}`, async () => {
        const claimed = await bounded(signal => service.claim(session.id, signal));
        if (!claimed) return;
        let receipt;
        try { receipt = await bounded(signal => intake(claimed, signal)); }
        catch (error) {
          if (!error.hubRefusal || stopped) throw error;
          await bounded(signal => service.failHandoff(session.id, error.message, signal));
          return;
        }
        if (stopped) return;
        await bounded(signal => service.complete(session.id, receipt, signal));
      });
    }
  }

  async function statuses() {
    // Held by its own one-minute gate: neither a failure nor a recovery.
    if (now() - statusAt < OPEN_MS) return false;
    statusAt = now();
    const sessions = await bounded(signal => service.sessions(signal));
    const ids = new Set(sessions.map(session => session.id));
    for (const id of checked.keys()) if (!ids.has(id)) checked.delete(id);
    const due = sessions.filter(session => {
      const prior = checked.get(session.id);
      const cadence = statusCadence(session.status, now());
      return cadence !== Infinity && (prior === undefined || now() - prior >= cadence) && now() >= (failures.get(`status:${session.id}`)?.until ?? 0);
    });
    if (!due.length || stopped) return;
    const documents = await bounded(signal => readStatuses(due, signal));
    for (const session of due) {
      await attempt(`status:${session.id}`, async () => {
        const document = documents.get(session.id);
        if (!document) throw new Error("missing session status");
        if (!isDeepStrictEqual(document, session.status)) await bounded(signal => service.status(session.id, document, signal));
        checked.set(session.id, now());
      });
    }
  }

  async function deliverReplies(kind) {
    const ticket = kind === "ticket";
    const pending = await bounded(signal => ticket ? service.ticketReplies(signal) : service.requestReplies(signal));
    const receipts = new Map();
    for (const reply of pending) {
      const id = `${kind}:${reply.key}`;
      await attempt(`reply:${id}`, async () => {
        if (!ticket && reply.kind === "redirect" && !reply.to) return;
        const progress = replies.get(id) ?? { tries: 0 };
        if (!progress.result) {
          let receipt;
          if (ticket) {
            const session = reply.ticket.split("/")[0];
            if (!receipts.has(session)) receipts.set(session, await bounded(signal => service.handoff(session, signal)));
            receipt = receipts.get(session).receipt;
            if (!receipt) throw new Error("Ticket hand-off has no receipt yet");
          }
          try {
            await bounded(signal => ticket ? deliverTicket(reply, receipt, signal) : deliverRequestReply(reply, signal));
            progress.result = { state: "delivered", error: null };
          } catch (error) {
            if (error.retryable || stopped) throw error;
            progress.tries++;
            if (progress.tries >= 5) progress.result = { state: "failed",
              error: error.hubRefusal ? error.message.slice(0, 4000) : "Trantor could not process this reply after five tries." };
          }
          replies.set(id, progress);
        }
        if (!progress.result || stopped) return;
        await bounded(signal => ticket ? service.ticketReplyResult(reply.key, progress.result, signal) :
          service.requestReplyResult(reply.key, progress.result, signal));
        replies.delete(id);
      });
    }
  }

  async function rosterPass() {
    if (now() - rosterAt < DONE_MS) return;
    const text = await bounded(signal => service.roster(signal));
    if (text !== roster) {
      await bounded(signal => pushRoster(JSON.parse(text), signal));
      roster = text;
    }
    rosterAt = now();
  }

  async function requestsPass() {
    const rows = await bounded(signal => readRequests(signal));
    const present = new Set(rows.map(row => `${row.project}#${row.id}`));
    for (const id of published.keys()) if (!present.has(id)) published.delete(id);
    for (const row of rows) {
      const id = `${row.project}#${row.id}`;
      if (isDeepStrictEqual(published.get(id), row)) continue;
      await attempt(`request:${id}`, async () => {
        await bounded(signal => service.putRequest(id, row, signal));
        published.set(id, structuredClone(row));
      });
    }
  }

  async function tick() {
    if (stopped || running) return { skipped: true };
    if (!enabled) {
      if (!announced) log(`[trantor] Capture relay off: ${disabledReason}`);
      announced = true;
      return { disabled: true };
    }
    running = true;
    try {
      // A heartbeat is attempted on every pass, including passes with failed work.
      try { await bounded(signal => service.heartbeat(signal)); if (!stopped) relayLog.recovered("heartbeat"); }
      catch (error) { if (!stopped) relayLog.failed("heartbeat", describeFailure(error, { key: "heartbeat", timeoutMs, call: callWith(calling) }), TICK_MS); }
      await attempt("handoffs", handoffs);
      if (deliverTicket) await attempt("ticketReplies", () => deliverReplies("ticket"));
      await attempt("statuses", statuses);
      if (pushRoster) await attempt("roster", rosterPass);
      if (readRequests) await attempt("requests", requestsPass);
      if (deliverRequestReply) await attempt("requestReplies", () => deliverReplies("request"));
      return { skipped: false };
    } finally { running = false; }
  }

  return {
    tick,
    start() {
      if (timer || stopped) return;
      void tick();
      if (enabled) { timer = setInterval(() => { void tick(); }, TICK_MS); timer.unref(); }
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      for (const controller of controllers) controller.abort();
    },
  };
}
