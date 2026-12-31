import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hasContractText, cardRefs } from "../lib/turn-policy.mjs";
import { activeCapture, captureWork, standbyWrite } from "./orchestrator-work.mjs";
import { captureKey } from "./capture-keys.mjs";
import { captureApproval } from "./capture-approval.mjs";
import { maySettle } from "./question-rights.mjs";
import { requestFor } from "./requests.mjs";
import { rememberRows } from "./lease-memory.mjs";
import { patient } from "../lib/pg-connection.mjs";

const lifetime = 300_000;
const paths = new Set(["/task/update", "/task/checklist-toggle", "/send", "/dispatch", "/verify"]);
const stale = { code: "stale_orchestrator", error: "current orchestrator lease required" };

// Runs one at a time per project, in the order they came.
function inTurn() {
  const pending = new Map();
  return async (project, run) => {
    const before = pending.get(project);
    let release;
    const next = new Promise(resolve => { release = resolve; });
    pending.set(project, next);
    await before;
    try { return await run(); }
    finally {
      release();
      if (pending.get(project) === next) pending.delete(project);
    }
  };
}

// JSON hubs have one writer. Publish the new generation before acknowledging it, independently
// of the periodic board snapshot. An unreadable store must never reset the generation.
export function fileLeases(path) {
  const rows = new Map(existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : []);
  const queue = inTurn();
  return {
    read: project => rows.get(project),
    locked: (project, run) => queue(project, () => run(rows.get(project), row => {
      const updated = new Map(rows).set(project, row);
      writeFileSync(path + ".tmp", JSON.stringify([...updated]), { mode: 0o600, flush: true });
      renameSync(path + ".tmp", path);
      rows.set(project, row);
    })),
  };
}

// A separate row lock also serializes a second hub sharing this organization. What runs under a lease
// needs the store's connections, so leases take theirs from `locks`: holders can never use up the other pool.
export async function postgresLeases(pool, org, locks = pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS orchestrator_leases (
    org_id text NOT NULL, project text NOT NULL, holder jsonb, PRIMARY KEY(org_id,project))`);
  const select = "SELECT holder FROM orchestrator_leases WHERE org_id=$1 AND project=$2";
  const queue = inTurn();
  return {
    async read(project) { return (await pool.query(select, [org, project])).rows[0]?.holder; },
    locked: (project, run) => queue(project, async () => {
      const client = patient(await locks.connect());
      try {
        await client.query("BEGIN");
        await client.query("INSERT INTO orchestrator_leases(org_id,project) VALUES($1,$2) ON CONFLICT DO NOTHING", [org, project]);
        const row = (await client.query(select + " FOR UPDATE", [org, project])).rows[0].holder;
        const result = await run(row, holder => client.query(
          "UPDATE orchestrator_leases SET holder=$3 WHERE org_id=$1 AND project=$2", [org, project, holder]));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.rollback();
        throw error;
      } finally { client.release(); }
    }),
  };
}

function active(row, now) {
  return row && row.expiresAt > now;
}

export function leaseView(row, now) {
  if (!active(row, now)) return { state: "absent", generation: row?.generation || 0 };
  const { machine, session, generation, renewedAt, expiresAt } = row;
  return { state: "held", machine, session, generation, renewedAt, expiresAt };
}

function matches(host, auth) {
  return auth?.trusted && !auth.superseded && auth.instancePubkey && host.pubkey === auth.pubkey
    && host.session === auth.identity?.name;
}

function owns(row, auth, now) {
  return active(row, now) && matches(row, auth) && row.instance === auth.instancePubkey;
}

export function createLeases({ policies, store: records, now = Date.now }) {
  const store = rememberRows(records);
  const view = async project => leaseView(await store.read(project), now());
  const load = () => Promise.all([...policies.keys()].map(view));
  /// The holder, or the primary host while nobody holds the lease. Null for a project without one.
  function lead(project) {
    const hosts = policies.get(project);
    if (!hosts?.length) return null;
    const row = store.known(project);
    const held = !!active(row, now()) && hosts.some(host => host.session === row.session && host.pubkey === row.pubkey);
    const { session, machine, pubkey } = held ? row : hosts[0];
    return { session, machine, pubkey, held, renewedAt: held ? row.renewedAt : 0 };
  }
  async function acquire(project, auth, input) {
    const hosts = policies.get(project);
    const rank = hosts.findIndex(host => matches(host, auth) && host.machine === input.machine);
    if (rank < 0) return { status: 403, body: { error: "unrecognized orchestrator instance" } };
    return store.locked(project, async (row, save) => {
      const at = now();
      const same = owns(row, auth, at);
      const renewing = input.generation !== undefined;
      if (input.release === true) {
        if (!same || row.generation !== input.generation) return { status: 409, body: stale };
        const released = { ...row, expiresAt: at };
        await save(released);
        return { status: 200, body: leaseView(released, at) };
      }
      if (renewing && (!same || row.generation !== input.generation)) {
        // `own` tells a relay whose answer got lost that it holds the lease itself, and no second copy does.
        return { status: 409, body: { ...stale, holder: { ...leaseView(row, at), ...(same && { own: true }) } } };
      }
      const reconnect = active(row, at) && matches(row, auth);
      const currentRank = hosts.findIndex(h => h.pubkey === row?.pubkey);
      if (!same && !reconnect && ((rank > 0 && !row) || (active(row, at) && rank >= currentRank))) {
        return { status: 409, body: { ...stale, holder: leaseView(row, at) } };
      }
      const { machine, session, pubkey } = hosts[rank];
      const holder = { machine, session, pubkey, instance: auth.instancePubkey,
        generation: same ? row.generation : (row?.generation || 0) + 1, renewedAt: at, expiresAt: at + lifetime };
      await save(holder);
      return { status: 200, changed: !same, rank, body: leaseView(holder, at) };
    });
  }
  return { policies, store, now, view, load, lead, acquire };
}

export async function routeLease({ req, res, q, P, auth, ctx }) {
  if (P !== "/orchestrator/lease") return false;
  const input = req.method === "POST" ? await ctx.body(req) : q;
  const project = ctx.canon(input.project);
  const leases = ctx.leases;
  if (!leases?.policies.has(project)) return ctx.json(res, 404, { error: "orchestration disabled" });
  if (req.method === "GET") return ctx.json(res, 200, await leases.view(project));
  if (req.method !== "POST") return ctx.json(res, 405, { error: "method not allowed" });
  if (captureApproval(ctx.state, project, leases) !== "ask") return ctx.json(res, 409, { error: "ask policy required" });
  const result = await leases.acquire(project, auth, input);
  // A displaced relay asks again each minute with the holder's generation. That is a retry, not another loss.
  // Nor is a lease this very relay holds under a newer generation.
  const { holder } = result.body;
  const retry = holder?.state === "held" && (holder.own || holder.generation === input.generation);
  if (result.status !== 200 && input.generation !== undefined && !retry) {
    ctx.appendEvent?.("orchestrator.lease_lost", project, auth.identity?.name || "", {
      machine: input.machine, generation: input.generation, error: result.body.error,
    });
  }
  if (result.status === 200 && result.rank > 0) result.body.work = await captureWork(ctx, project);
  if (result.changed) {
    const { machine, session, generation } = result.body;
    ctx.appendEvent?.("orchestrator.changed", project, session, { machine, generation });
    const task = activeCapture(ctx.state, project);
    if (!result.rank && task) ctx.hubSend?.(session,
      `Orchestration returned. Reconcile Capture #${task.id} (${task.status}) and pending questions before dispatch.`, project);
  }
  return ctx.json(res, result.status, result.body);
}

// The reason a non-orchestrator write is refused, or "" when it may run. One function decides
// and explains, so the refusal text can never drift from the rule it cites (#18281).
const NOT_OWNER = "not the card's assignee";

function workerWrite({ state, hosts, auth, path, input, project, checkOwner = true }) {
  const session = auth.identity?.name;
  const peer = state.peers[session];
  if (!auth.trusted || auth.superseded || peer?.kind !== "agent" || peer.project !== project || peer.pubkey !== auth.pubkey)
    return "only an enrolled seat of this project writes here without the orchestrator lease";
  if (path === "/send") {
    if (input.to === "recorder") return "only the orchestrator may ask the recorder";
    const asks = input.kind === "ask";
    if (asks && !state.tasks.some(t => t.id === cardRefs(input.text)[0] && t.project === project && t.assignee === session))
      return `relay_ask is accepted on a card assigned to you; card #${cardRefs(input.text)[0] ?? "?"} is not yours in ${project}`;
    // #18281: a question keeps its words on the way to whoever leads. Another seat could take them for an order.
    const lead = hosts.some(host => host.session === input.to) || state.peers[input.to]?.kind === "orch" || /^(?:owner$|person:)/.test(input.to || "");
    if (input.kind === "contract" || (hasContractText(input.text) && !(asks && lead)))
      return "that reads like a work order, and only the orchestrator hands those out. Put a question to the orchestrator with relay_ask, or word it differently";
    return "";
  }
  const task = state.tasks.find(t => t.id === Number(input.id) && t.project === project);
  if (!task) return `card #${Number(input.id) || "?"} does not exist in ${project}`;
  if (checkOwner && task.assignee !== session) return NOT_OWNER;
  if (path === "/task/checklist-toggle") return "";
  if (path === "/task/update" && !input.delete && input.assignee === undefined && input.status !== "done") return "";
  if (input.delete) return "only the orchestrator may delete a card";
  if (input.assignee !== undefined) return "only the orchestrator may reassign a card";
  return "only the orchestrator may close a card to done";
}

function systemSend(ctx, auth, input, project) {
  if (!auth.trusted || auth.superseded || !auth.pubkey || !auth.identity ||
      input.to === "recorder" || input.kind === "contract" || input.kind === "ask" || hasContractText(input.text)) return false;
  // Duty is appointed by the owner; authenticate supplies its enrolled identity, never input.from.
  if (ctx.duty?.session && auth.identity.kind === "agent" && auth.identity.name === ctx.duty.session) return true;
  // bin/canary.mjs signs its broadcast and owner notification with the owner's human key.
  // Overseer uses hubSend internally and needs no HTTP identity exemption.
  return auth.identity.kind === "human" && input.kind === "canary" &&
    (input.to === "all" || input.to === auth.identity.name) && ctx.scopeAllows(auth.identity, project, "owner");
}

// #17631: a person's answer to a question addressed to them is not orchestration. It goes only to
// the session that asked, and only on the project it asked about.
function ownerAnswer(ctx, auth, input, project) {
  if (!auth.trusted || auth.superseded || !auth.pubkey || auth.identity?.kind !== "human" || !input.re ||
      (input.kind && input.kind !== "delivery") || hasContractText(input.text)) return false;
  const row = requestFor(ctx.state, "question", Number(input.re));
  if (row) {
    return row.project === project && (row.asker === input.to || !!row.former?.includes(input.to)) && maySettle(ctx, auth, row, auth.identity.name);
  }
  const ask = ctx.state.messages.find(m => m.id === Number(input.re));
  return ask?.kind === "ask" && ask.project === project && ask.from === input.to &&
    (ask.to === "owner" || ask.to.startsWith("person:")) && maySettle(ctx, auth, ask, auth.identity.name);
}

export async function withLease({ ctx, auth, path, input, project, res, attempt }, run) {
  const leases = ctx.leases;
  const hosts = leases?.policies.get(project);
  if (!hosts || !paths.has(path)) return run();
  if (path === "/send" && (systemSend(ctx, auth, input, project) || ownerAnswer(ctx, auth, input, project))) return run();
  const configured = hosts.some(host => host.pubkey === auth.pubkey || host.session === auth.identity?.name);
  if (!configured && path === "/send" && auth.trusted && !auth.superseded && auth.identity?.kind === "human" &&
      input.kind === "delivery" && !input.re && captureKey(input.key) && !hasContractText(input.text) &&
      hosts.some(host => host.session === input.to)) {
    const tickets = ctx.state.projectMeta[project]?.captureKeys || [];
    if (tickets.some(row => row.kind === "card" && row.key.startsWith(input.key + "/"))) return run();
  }
  if (!configured) {
    let refusal = workerWrite({ state: ctx.state, hosts, auth, path, input, project });
    if (!refusal) return run();
    if (refusal === NOT_OWNER) {
      // Own-card writes stay fenced to the assignee — unless the shape itself is orchestrator-only,
      // which is the truer refusal and keeps the diagnostic from masking it.
      refusal = workerWrite({ state: ctx.state, hosts, auth, path, input, project, checkOwner: false });
      if (!refusal) {
        const task = ctx.state.tasks.find(t => t.id === Number(input.id) && t.project === project);
        return ctx.json(res, 403, { code: "not_card_owner",
          error: `card #${task.id} is assigned to ${task.assignee || "(none)"}; ask your orchestrator to relay_task_assign it to you` });
      }
    }
    // A refused seat write names its real reason; "current orchestrator lease required" stays the
    // orchestrator's answer, whose fix is to hold the lease, not to change the write.
    return ctx.json(res, 409, { code: "worker_write_refused", error: refusal });
  }
  const generation = input.orchestratorGeneration;
  delete input.orchestratorGeneration;
  return answerAfter(auth, () => leases.store.locked(project, row => {
    const valid = () => hosts.some(host => matches(host, auth)) && owns(row, auth, leases.now())
      && row.generation === generation && captureApproval(ctx.state, project, leases) === "ask";
    if (!valid()) return ctx.json(res, 409, stale);
    const standby = hosts[0].pubkey !== auth.pubkey;
    if (standby) auth.standby = true;
    const permitted = () => !standby || (attempt ? activeCapture(ctx.state, project)?.id === attempt.card
      : standbyWrite(activeCapture(ctx.state, project), path, input));
    if (!permitted()) return ctx.json(res, 403, { error: "outside approved standby work" });
    auth.checkOrchestrator = () => {
      if (!valid() || !permitted()) throw Object.assign(new Error(stale.error), { status: 409, code: stale.code });
    };
    return run();
  }));
}

// Work under a lease leaves in auth.afterLease what has to wait for a save. Waiting with the lease in
// hand would hold up every other writer of the project, and the save itself where connections are shared.
async function answerAfter(auth, locked) {
  const waiting = auth.afterLease = [];
  let result;
  try { result = await locked(); }
  catch (error) { if (!waiting.length) throw error; }
  finally { delete auth.afterLease; }
  for (const answer of waiting) result = await answer();
  return result;
}
