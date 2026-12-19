import { routeIntake } from "./routes/intake.mjs";
import { routeCards } from "./routes/cards.mjs";
import { routeMessages } from "./routes/messages.mjs";
import { reconcileCaptureAvailability } from "./capture-availability.mjs";
import { captureStatuses } from "../lib/capture/status.mjs";
import { handoffMessage } from "../lib/capture/handoff.mjs";
import { registeredOrchestrator } from "../lib/orchestrator-target.mjs";

export function createCaptureRelayHub(ctx) {
  const by = "capture-relay";
  // Only the hub invokes this adapter; no network route grants this internal owner authority.
  async function request(path, input, state = ctx.state) {
    const url = new URL(path, "http://hub");
    let response;
    const runtime = { ...ctx, state, body: async () => input, canRead: () => true,
      json: (_res, status, body) => { response = { status, body }; return true; } };
    const call = { req: { method: input === undefined ? "GET" : "POST" }, res: {},
      P: url.pathname, q: Object.fromEntries(url.searchParams), ctx: runtime,
      auth: { ok: true, trusted: true, identity: { name: by, kind: "human", scopes: [{ project: "*", role: "owner" }] } } };
    for (const route of [routeIntake, routeCards, routeMessages]) {
      if (await route(call)) break;
    }
    if (!response || response.status >= 400) throw new Error("Capture hub operation failed");
    if (input !== undefined) reconcileCaptureAvailability(ctx);
    return response;
  }

  async function intake(claimed, signal) {
    const { session, tickets, bundle_url: bundle, machine = "" } = claimed;
    for (const ticket of tickets) {
      if (ticket.text.length + bundle.length * 2 + 200 > 256 * 1024) throw new Error("Capture ticket exceeds the hub note limit");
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
      if (!to) throw new Error("No project orchestrator registered");
      const result = (await request("/send", { project: session.project, from: by, to,
        key: `capture:${session.id}`, kind: "delivery", text: handoffMessage(session.title, Object.values(receipt.tickets).map(row => row.card), bundle) })).body;
      receipt.message = { state: "done", id: result.id };
    }
    await ctx.flush({ signal });
    return receipt;
  }

  async function readStatuses(sessions, signal) {
    signal.throwIfAborted();
    // One snapshot for the batch keeps cross-project sessions on the same hub revision.
    const state = structuredClone(ctx.state);
    const result = await captureStatuses({ receipts: sessions.map(row => row.receipt), sessions: sessions.map(row => row.id),
      request: path => request(path, undefined, state) });
    return new Map(result.sessions.map(({ session, ...document }) => [session, document]));
  }
  return { intake, readStatuses };
}
