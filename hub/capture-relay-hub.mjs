import { routeIntake } from "./routes/intake.mjs";
import { routeCards } from "./routes/cards.mjs";
import { routeMessages } from "./routes/messages.mjs";
import { reconcileCaptureAvailability } from "./capture-availability.mjs";
import { captureStatus, captureStatuses } from "../lib/capture/status.mjs";
import { handoffMessage } from "../lib/capture/handoff.mjs";
import { registeredOrchestrator } from "../lib/orchestrator-target.mjs";
import { routePeople } from "./people.mjs";
import { asString } from "../lib/decode.mjs";

export function createCaptureRelayHub(ctx) {
  const by = "capture-relay";
  const refusal = message => Object.assign(new Error(message), { hubRefusal: true });
  async function flush(signal) {
    try { await ctx.flush({ signal }); }
    catch { throw Object.assign(new Error("Hub persistence is not confirmed; retry later."), { retryable: true }); }
  }
  // Only the hub invokes this adapter; no network route grants this internal owner authority.
  async function request(path, input, state = ctx.state) {
    const url = new URL(path, "http://hub");
    let response;
    const runtime = { ...ctx, state, body: async () => input, canRead: () => true,
      json: (_res, status, body) => { response = { status, body }; return true; } };
    const call = { req: { method: input === undefined ? "GET" : "POST" }, res: {},
      P: url.pathname, q: Object.fromEntries(url.searchParams), ctx: runtime,
      auth: { ok: true, trusted: true, identity: { name: by, kind: "human", scopes: [{ project: "*", role: "owner" }] } } };
    for (const route of [routeIntake, routeCards, routeMessages, routePeople]) {
      if (await route(call)) break;
    }
    if (!response || response.status >= 400) throw refusal(asString(response?.body?.error) || "Capture hub operation failed");
    if (input !== undefined) reconcileCaptureAvailability(ctx);
    return response;
  }

  async function file(claimed, signal) {
    const { session, tickets, bundle_url: bundle, machine = "" } = claimed;
    for (const ticket of tickets) {
      if (ticket.text.length + bundle.length * 2 + 200 > 256 * 1024) throw refusal("Capture ticket exceeds the hub note limit");
    }
    const receipt = { schema: 1, project: session.project, tickets: {}, message: { state: "pending", id: null } };
    for (const ticket of tickets) {
      signal.throwIfAborted();
      let result;
      if (session.project === null) {
        result = (await request("/intake", { by, recorded_by: session.recorded_by, session,
          ticket: ticket.id, title: ticket.title, text: ticket.text, revision: ticket.revision, bundle, machine })).body;
        receipt.tickets[ticket.id] = { revision: ticket.revision, card: result.intake.card ?? null, intake: result.intake.intake_id, state: "done" };
      } else {
        const drill = `Reproduce the steps using the Capture bundle: ${bundle}.`;
        result = (await request("/task", { by, project: session.project, source: "capture", recorded_by: session.recorded_by,
          machine, title: ticket.title, drill, note: `capture:${ticket.id}\n${ticket.text}\n\nBundle (Trantor Tickets): ${bundle}\nDrill: ${drill}` })).body;
        receipt.tickets[ticket.id] = { revision: ticket.revision, card: result.task.id, state: "done" };
      }
    }
    signal.throwIfAborted();
    if (session.project === null) {
      const result = (await request("/intake/announce", { by, session })).body;
      receipt.message = { state: "done", id: result.id };
    } else {
      const to = registeredOrchestrator(ctx.state.peers, { project: session.project, session: by });
      if (!to) throw refusal("No project orchestrator registered");
      const result = (await request("/send", { project: session.project, from: by, to,
        key: `capture:${session.id}`, kind: "delivery", text: handoffMessage(session.title, Object.values(receipt.tickets).map(row => row.card), bundle) })).body;
      receipt.message = { state: "done", id: result.id };
    }
    await flush(signal);
    return receipt;
  }

  async function intake(claimed, signal) {
    try { return await file(claimed, signal); }
    catch (error) {
      // A refused partial filing must be durable before its failed result is published.
      if (error.hubRefusal) await flush(signal);
      throw error;
    }
  }

  async function readStatuses(sessions, signal) {
    signal.throwIfAborted();
    // One snapshot for the batch keeps cross-project sessions on the same hub revision.
    const state = structuredClone(ctx.state);
    const result = await captureStatuses({ receipts: sessions.map(row => row.receipt), sessions: sessions.map(row => row.id),
      request: path => request(path, undefined, state) });
    return new Map(result.sessions.map(({ session, ...document }) => [session, document]));
  }
  async function deliverTicket(reply, receipt, signal) {
    signal.throwIfAborted();
    const current = await captureStatus({ receipt, request: path => request(path) });
    const ticket = current.tickets.find(row => row.id === reply.ticket);
    const project = ticket?.project ?? current.project;
    if (!ticket?.card || !project) throw refusal("Ticket has no project card.");
    const message = { project, card: ticket.card, from: by, by: reply.by.display_name, text: reply.text, key: reply.key };
    if (reply.kind !== "ask") message.re = ticket.open_question;
    signal.throwIfAborted();
    await request(reply.kind === "ask" ? "/capture/ask" : "/capture/reply", message);
    await flush(signal);
  }

  async function pushRoster(roster, signal) {
    signal.throwIfAborted();
    await request("/people", roster);
    await flush(signal);
  }

  async function readRequests(signal) {
    signal.throwIfAborted();
    return (await request("/requests")).body.requests;
  }

  async function deliverRequestReply(reply, signal) {
    signal.throwIfAborted();
    const redirect = reply.kind === "redirect";
    const task = redirect ? (await request(`/card?id=${reply.card}`)).body.task :
      (await request(`/requests?card=${reply.card}`)).body.requests.find(row => row.id === reply.card);
    if (!task || task.project !== reply.project || (task.kind !== "request" && !(redirect && task.source === "capture"))) {
      throw refusal("Request card not found in this project.");
    }
    const message = { card: task.id, project: task.project, from: by, by: reply.by.display_name, text: reply.text, key: reply.key };
    if (redirect) {
      const status = (await request(`/capture/status?project=${encodeURIComponent(task.project)}&cards=${task.id}`)).body;
      message.re = status.cards.find(row => row.id === task.id)?.open_question ?? null;
      message.to = reply.to.id;
    } else message.re = task.open_question;
    signal.throwIfAborted();
    await request(redirect ? "/requests/redirect" : "/requests/answer", message);
    await flush(signal);
  }
  return { intake, readStatuses, deliverTicket, pushRoster, readRequests, deliverRequestReply };
}
