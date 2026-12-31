#!/usr/bin/env node
import { maintenanceJob, measuredJob } from "./hub/maintenance.mjs";
import { CAPTURE_STATE_WRITES, reconcileCaptureAvailability, reconcileCaptureAvailabilitySteps } from "./hub/capture-availability.mjs";
import "./hub/startup-config.mjs";
import http from "node:http";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { assertNoSecrets } from "./lib/scrub.mjs";
import { createDispatcherTick } from "./lib/dispatcher/store.mjs";
import { createDispatcherPruner, resolvePruneMode } from "./lib/dispatcher/prune.mjs";
import { readConfig } from "./lib/project.mjs";
import { DEFAULT_ORG } from "./lib/store-contract.mjs";
import { createStoreRuntime } from "./hub/store.mjs";
import { createAuthRuntime } from "./hub/auth.mjs";
import { createPublicGate } from "./hub/public.mjs";
import { checkCaptureDeadlines } from "./hub/capture-progress.mjs";
import { createEventRuntime } from "./hub/events.mjs";
import { createReaper } from "./hub/reaper.mjs";
import { mergeFinishedSubagents } from "./hub/subagent-cards.mjs";
import { createDuty } from "./hub/duty.mjs";
import { createOverseer } from "./hub/overseer.mjs";
import { derivePhases } from "./hub/phases.mjs";
import { orchestrationPolicies } from "./lib/orchestration.mjs";
import { createLeases, fileLeases, postgresLeases, routeLease, withLease } from "./hub/orchestrator-leases.mjs";
import { routeAdmin } from "./hub/routes/admin.mjs";
import { routeCards } from "./hub/routes/cards.mjs";
import { routeProposals } from "./hub/routes/proposals.mjs";
import { routeRequests } from "./hub/routes/requests.mjs";
import { routeInsights } from "./hub/routes/insights.mjs";
import { routeMessages } from "./hub/routes/messages.mjs";
import { routeGitPolicy } from "./hub/routes/git-policy.mjs";
import { routeSeatChecks } from "./hub/routes/seat-checks.mjs";
import { routeTryAnswer } from "./hub/routes/try-answer.mjs";
import { routeReviews } from "./hub/routes/reviews.mjs";
import { createLiveActivities } from "./hub/live-activities.mjs";
import { createLive } from './hub/live.mjs';
import { routeLive } from './hub/routes/live.mjs';
import { routeLiveActivities } from "./hub/routes/live-activities.mjs";
import { createNeedsYouRuntime } from "./hub/routes/needs-you.mjs";
import { routeNotifications } from "./hub/routes/notifications.mjs";
import { routeDevices } from "./hub/routes/devices.mjs";
import { createSessionRuntime } from "./hub/routes/session.mjs";
import { createPhonePreviewRuntime } from "./hub/routes/phone-preview.mjs";
import { routeWorktreeStatus } from "./hub/routes/worktree-status.mjs";
import { routeProjectLogo } from "./hub/routes/project-logo.mjs";
import { routeProjectMap } from "./hub/routes/project-map.mjs";
import { routeUnmerged } from "./hub/routes/unmerged.mjs";
import { routeDispatcher } from "./hub/routes/dispatcher.mjs";
import { dispatcherUnavailable, routeDispatcherOperations } from "./hub/routes/dispatcher-operations.mjs";
import { routePeople } from "./hub/people.mjs";
import { routeIntake } from "./hub/routes/intake.mjs";
import { routeRentals } from "./hub/routes/rentals.mjs";
import { routeCapacity } from "./hub/routes/capacity.mjs";   // #14653: registered ahead of sessionChat so the /machines/health mirror runs first
import { routeMachineKeeper, restoreKeeperDrains, restoreKeeperMode, restoreKeeperReservations } from "./hub/machine-keeper.mjs";   // #19113: machine states and /machines/place
import { createNotifier } from "./hub/notifier.mjs";
import { createHubDiagnostics } from "./lib/hub-diagnostics.mjs";
import { createRelayMeter, toolFor, cardOf, seatOf, skipHuman } from "./hub/relay-meter.mjs";
import { createCaptureRelay } from "./hub/capture-relay.mjs";
import { createCaptureRelayService } from "./hub/capture-relay-service.mjs";
import { createCaptureRelayHub } from "./hub/capture-relay-hub.mjs";

const PORT = Number(process.env.RELAY_PORT || 4477);
const HOST = process.env.RELAY_HOST || "127.0.0.1";
const DATA_DIR = process.env.RELAY_DATA_DIR || join(homedir(), ".agent-bus");
const DATA = process.env.RELAY_STATE || join(DATA_DIR, "bus.json");
const RAW_STORE_KIND = String(process.env.RELAY_STORE || "").toLowerCase();
const PG_URL = process.env.RELAY_DATABASE_URL || process.env.POSTGRES_URL ||
  ((RAW_STORE_KIND === "pg" || RAW_STORE_KIND === "postgres") ? process.env.DATABASE_URL : "");
const STORE_KIND = RAW_STORE_KIND || (PG_URL ? "pg" : "json");
const ORG_ID = process.env.RELAY_ORG_ID || DEFAULT_ORG;
const AUTH_MODE = ["off", "warn", "enforce"].includes(process.env.RELAY_AUTH) ? process.env.RELAY_AUTH : "enforce";
// The public front door (Tailscale Funnel, v1.4) — /health reports it so clients learn the
// address the phone can reach without Tailscale. Empty when the hub has none.
const PUBLIC_URL = String(process.env.RELAY_PUBLIC_URL || "").trim().replace(/\/+$/, "");
const ENROLL_MODE = process.env.RELAY_ENROLL || "tofu";
const ONLINE_MS = Number(process.env.RELAY_ONLINE_MS || 5 * 60 * 1000);
const PEER_TTL_DEFAULT_MS = 21600000;
const peerTtlRaw = Number(process.env.RELAY_PEER_TTL_MS || PEER_TTL_DEFAULT_MS);
const PEER_TTL_MS = Math.max(Number.isFinite(peerTtlRaw) ? peerTtlRaw : PEER_TTL_DEFAULT_MS, ONLINE_MS);
// #8723: the memory row a TTL-expired peer becomes is not immortal either — after this long quiet
// it is forgotten outright. Floored at PEER_TTL_MS so every row gets its memory phase before deletion.
const PEER_FORGET_DEFAULT_MS = 30 * 24 * 60 * 60 * 1000;
const forgetRaw = Number(process.env.RELAY_PEER_FORGET_MS || PEER_FORGET_DEFAULT_MS);
const PEER_FORGET_MS = Math.max(Number.isFinite(forgetRaw) ? forgetRaw : PEER_FORGET_DEFAULT_MS, PEER_TTL_MS);
const REAP_GRACE_MS = Number(process.env.RELAY_REAP_GRACE_MS || 15 * 60 * 1000);
const SUPERSEDE_GRACE_MS = Number(process.env.RELAY_SUPERSEDE_GRACE_MS || REAP_GRACE_MS);
const TODO_STALE_DEFAULT_MS = 14 * 24 * 60 * 60 * 1000;
const TODO_STALE_MS = Number.isFinite(Number(process.env.RELAY_TODO_STALE_MS))
  ? Math.max(0, Number(process.env.RELAY_TODO_STALE_MS)) : TODO_STALE_DEFAULT_MS;
const FOCUS_OFFLINE_MS = Number(process.env.RELAY_FOCUS_OFFLINE_MS || ONLINE_MS);
const FOCUS_IDLE_MS = Number(process.env.RELAY_FOCUS_IDLE_MS || 6 * 60 * 60 * 1000);
const REAP_INTERVAL_MS = Number(process.env.RELAY_REAP_INTERVAL_MS || 60000);
const CONTRACT_ABANDON_MS = Number(process.env.RELAY_CONTRACT_ABANDON_MS || 60 * 60 * 1000);
const CONTRACT_WINDOW_MS = Number(process.env.RELAY_CONTRACT_WINDOW_MS || 24 * 60 * 60 * 1000);
const OVERSEER_TICK_MS = Number(process.env.RELAY_OVERSEER_TICK_MS || 30 * 1000);

// The smoke runs beside a live hub on the same data, so it only reads.
const SMOKE = process.argv.includes("--smoke");
if (!SMOKE && !existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
const hostName = String(HOST || "").toLowerCase();
const LOOPBACK_BIND = hostName === "localhost" || hostName === "::1" || hostName === "[::1]" || hostName.startsWith("127.");
if (!LOOPBACK_BIND && AUTH_MODE !== "enforce") {
  process.stderr.write(`[trantor] refusing non-loopback bind ${HOST}:${PORT} with RELAY_AUTH=${AUTH_MODE}; use RELAY_AUTH=enforce\n`);
  process.exit(1);
}

const diagnostics = createHubDiagnostics();
const store = await createStoreRuntime({ STORE_KIND, PG_URL, ORG_ID, DATA, diagnostics, readOnly: SMOKE });
const policies = orchestrationPolicies();
let leases;
if (policies.size) {
  if (AUTH_MODE !== "enforce") throw new Error("Orchestrator leases require enforced authentication");
  if (PG_URL && !store.durableStore) throw new Error("Orchestrator lease database unavailable");
  const records = SMOKE ? null : store.durableStore ? await postgresLeases(store.durableStore.pool, ORG_ID, store.durableStore.lockPool()) : fileLeases(DATA + ".leases");
  leases = createLeases({ policies, store: records });
  if (records) await leases.load();
}
const seenNonces = new Map();
const authRuntime = createAuthRuntime({
  state: store.state, markDirty: store.markDirty, AUTH_MODE, SUPERSEDE_GRACE_MS,
  LOOPBACK_BIND, ENROLL_MODE, seenNonces, diagnostics, stored: store.stored, saving: () => store.persistHealth.view().ok,
});
let needsYou;
const notifier = createNotifier({ diagnostics, state: store.state, markDirty: store.markDirty, canRead: authRuntime.canRead,
  badgeCount: (identity, muted) => needsYou?.badgeCount(identity, muted) ?? 0 });
const events = createEventRuntime({ diagnostics, state: store.state, markDirty: store.markDirty, AUTH_MODE, ONLINE_MS, canon: authRuntime.canon, scopeAllows: authRuntime.scopeAllows, notifier, leases });
const relayMeter = createRelayMeter({ appendEvent: events.appendEvent, now: events.now });
if (SMOKE) {
  // The smoke exists to refuse a restart that would boot into a broken store: a configured pg
  // store that did not come up is a failure, not a fallback.
  const storeFailed = STORE_KIND === "pg" && !store.durableStore;
  const waiting = store.durableStore?.waitingSteps.length;
  await store.durableStore?.close?.();
  process.stderr.write(storeFailed
    ? `[trantor] hub smoke FAILED: store ${STORE_KIND} did not initialise\n`
    : `[trantor] hub smoke ok (store: ${STORE_KIND}${waiting ? `, ${waiting} database steps run at the start` : ""})\n`);
  process.exit(storeFailed ? 1 : 0);
}
const mergeSubagentCards = () => {
  if (mergeFinishedSubagents(store.state, authRuntime.subFp)) store.markDirty();
};
mergeSubagentCards();
// #19113: machine-keeper drains are hub state; the keeper's map is their live cache.
restoreKeeperDrains(store.state.keeperDrains);
restoreKeeperMode(store.state.keeperMode);
restoreKeeperReservations(store.state.keeperReservations);
setInterval(mergeSubagentCards, Number(process.env.RELAY_SUBAGENT_MERGE_MS || 3_600_000)).unref();
await store.persist();
const duty = createDuty({
  diagnostics, state: store.state, now: events.now, appendEvent: events.appendEvent,
  appendTaskLog: store.appendTaskLog, copyTask: store.copyTask, canon: authRuntime.canon,
  markDirty: store.markDirty, pushToStreams: events.pushToStreams, OVERSEER_TICK_MS, ONLINE_MS,
});
const reaper = createReaper({
  diagnostics, leases, hubSend: duty.hubSend, state: store.state, markDirty: store.markDirty, canon: authRuntime.canon,
  now: events.now, appendCardEvent: events.appendCardEvent, appendEvent: events.appendEvent,
  appendTaskLog: store.appendTaskLog, copyTask: store.copyTask, sweepPresence: events.sweepPresence, ONLINE_MS, PEER_TTL_MS, PEER_FORGET_MS,
  FOCUS_OFFLINE_MS, FOCUS_IDLE_MS, REAP_GRACE_MS, TODO_STALE_MS, REAP_INTERVAL_MS,
  CONTRACT_ABANDON_MS, CONTRACT_WINDOW_MS,
});
const overseer = createOverseer({
  diagnostics, state: store.state, fileClaims: events.fileClaims, now: events.now,
  appendEvent: events.appendEvent, markDirty: store.markDirty, duty,
});
store.startChangeSubscription(() => {
  events.pushEventToStreams({ ts: Date.now(), type: "hub.reload", project: "", by: "" });
  void notifier.notify({ type: "hub.reload" });
});

// #7755: a write carrying `_op` replays its stored outcome on a retry, and GET /_op answers
// committed / rejected / unknown, so a client timeout never has to guess whether the write landed.
const opOutcomes = new Map();
const OP_OUTCOME_WINDOW_MS = 3600000;
setInterval(measuredJob(diagnostics, "opOutcomes", () => {
  const cutoff = Date.now() - OP_OUTCOME_WINDOW_MS;
  for (const [id, o] of opOutcomes) { if (o.ts < cutoff) opOutcomes.delete(id); }
}), 60000).unref?.();
// An id names one write of one key: that key can send it again and gets the stored reply. The same id from another
// key is another write and is carried out, so an id two keys may both send does not make their work happen once.
// The fixed ids in use don't need that: a quota swap (bin/crew/continue.mjs) finds nothing left to move the second
// time, and a guardian alert (lib/guardian/runtime.mjs) carries its machine, which signs with one key.
const opKey = (auth, id) => id ? `${auth.pubkey || ""} ${String(id).slice(0, 80)}` : null;
// Only a definite answer is stored: 2xx is committed, 4xx is rejected, a 5xx stays unknown.
function recordOpOutcome(res, op) {
  const end = res.end.bind(res);
  res.end = (chunk, ...rest) => {
    const code = res.statusCode;
    if (code < 500 && !opOutcomes.has(op)) {
      let body = null; try { body = chunk ? JSON.parse(String(chunk)) : null; } catch {}
      opOutcomes.set(op, { ts: Date.now(), code, status: code < 400 ? "committed" : "rejected", body });
    }
    return end(chunk, ...rest);
  };
}

const context = {
  diagnostics, ...store, ...authRuntime, ...events, ...reaper, duty, overseer, derivePhases, leases, leaseOrg: ORG_ID,
  hubSend: duty.hubSend, assertNoSecrets, AUTH_MODE, ONLINE_MS, PEER_TTL_MS,
  REAP_GRACE_MS, CONTRACT_WINDOW_MS, CONTRACT_ABANDON_MS, PUBLIC_URL, relayMeter,
};
if (leases) setInterval(measuredJob(diagnostics, "captureDeadlines", () => checkCaptureDeadlines(context).catch(() => {
  console.error("[trantor] Capture progress check failed, retrying next minute");
})), 60_000).unref();
if (store.dispatcher && AUTH_MODE !== 'off') {
  setInterval(createDispatcherTick({ dispatcher: store.dispatcher }), 1000).unref();
  setInterval(() => store.dispatcher.tickShadow(), 1000).unref();
  const pruneMode = resolvePruneMode({ env: process.env, config: readConfig() });
  if (pruneMode !== 'off') {
    const pruneIntervalMs = Math.max(1000, Number(process.env.RELAY_DISPATCHER_PRUNE_INTERVAL_MS) || 3_600_000);
    const pruneInitialEnv = process.env.RELAY_DISPATCHER_PRUNE_INITIAL_DELAY_MS;
    const pruneInitialRaw = pruneInitialEnv != null && pruneInitialEnv !== "" ? Number(pruneInitialEnv) : NaN;
    const pruneInitialDelayMs = Number.isFinite(pruneInitialRaw) && pruneInitialRaw >= 0 ? pruneInitialRaw : 30_000;
    createDispatcherPruner({
      store: store.dispatcher.store, orgId: ORG_ID, mode: pruneMode,
      intervalMs: pruneIntervalMs, initialDelayMs: pruneInitialDelayMs,
    }).start();
  }
}
const sessionChat = createSessionRuntime({
  state: store.state, markDirty: store.markDirty,
  appendEvent: events.appendEvent, pushEventToStreams: events.pushEventToStreams, notifier,
  attachmentsDir: join(DATA_DIR, "attachments"),
});
context.listNeedsYouChat = sessionChat.listNeedsYouChat;
context.findNotificationAsk = (project, toolId) => sessionChat.findNotificationAsk(project, toolId);
context.queueProjectStart = sessionChat.queueProjectStart;
context.cancelPrompt = sessionChat.cancelPrompt;
context.forgetChat = sessionChat.forgetChat;
context.machineReports = sessionChat.machineReports;
const captureTick = maintenanceJob("captureTick", diagnostics, () => reconcileCaptureAvailabilitySteps(context));
setInterval(captureTick, Number(process.env.RELAY_CAPTURE_TICK_MS || 30_000)).unref();
const liveActivities = createLiveActivities({ diagnostics, state: store.state, markDirty: store.markDirty,
  canRead: authRuntime.canRead, notifier,
  needsYou: (identity, muted) => needsYou.activitySummary(identity, muted) });
notifier.observeActivities(liveActivities.notify);
context.liveActivities = liveActivities;
context.notifyNeedsYou = () => Promise.all([notifier.refreshBadges(), liveActivities.refresh()]);
needsYou = createNeedsYouRuntime(context);
events.observeChanges(needsYou.changed);
needsYou.refresh();
const phonePreview = createPhonePreviewRuntime();
context.live = createLive({ state: store.state, dir: join(DATA_DIR, 'live'), markDirty: store.markDirty, stored: store.stored,
  emit: events.pushEventToStreams });
setInterval(measuredJob(diagnostics, "liveSweep", () => {
  try { context.live.sweep(); } catch (error) { console.error(`[trantor] Live upkeep: ${error.message}`); }
}), 60_000).unref();
const routes = [routeProjectLogo, routeProjectMap, routeLive, routeRentals, needsYou.route, phonePreview.route, routeLease, routeLiveActivities, routeNotifications, routeGitPolicy, routeSeatChecks, routeDispatcher, routeDispatcherOperations, routeWorktreeStatus, routeUnmerged, routeDevices, routeAdmin, routePeople, routeIntake, routeTryAnswer, routeRequests, routeProposals, routeCards, routeInsights, routeMessages, routeReviews, routeMachineKeeper, routeCapacity, sessionChat.route];

const publicAuth = createAuthRuntime({
  state: store.state, markDirty: store.markDirty, AUTH_MODE: "enforce", SUPERSEDE_GRACE_MS,
  LOOPBACK_BIND: true, ENROLL_MODE: "invite", seenNonces, diagnostics, stored: store.stored, saving: () => store.persistHealth.view().ok,
});
const publicContext = { ...context, livePublic: true, ...publicAuth, AUTH_MODE: "enforce" };

function requestHandler(runtime, ctx, gate = null) {
  return async (req, res) => {
    diagnostics.beginRequest(req);
    const finish = () => diagnostics.endRequest(req, res);
    res.once("finish", finish);
    if (req.method !== "GET") res.once("finish", () => needsYou.afterWrite(req.method, new URL(req.url, "http://x").pathname, res.statusCode));
    res.once("close", finish);
    try {
      const u = new URL(req.url, "http://x");
      const q = Object.fromEntries(u.searchParams);
      const P = u.pathname;
      if (gate && !gate.admit(req, res, P)) return;
      if (P !== "/health") await ctx.ready();
      if (dispatcherUnavailable({ req, res, P, q, ctx })) return;
      const cap = gate ? runtime.bodyCap(P) : runtime.ownerBodyCap(req, P);
      let ownerAuth;
      if (req.method === "POST" || req.method === "PUT") {
        const raw = await runtime.rawBody(req, cap);
        if (raw === undefined) return runtime.json(res, 413, { error: `request body over the ${cap} byte cap` });
        if (req._bodyBytes > runtime.bodyCap(P)) {
          ownerAuth = await runtime.authenticate(req, runtime.authPath(u), true);
          if (!ownerAuth.ok) return runtime.json(res, ownerAuth.code || 401, { error: ownerAuth.error });
        }
      }
      const b0 = req.method === "POST" ? await runtime.body(req) : {};
      if (ownerAuth && !runtime.scopeAllows(ownerAuth.identity, runtime.projectFromRequest(P, q, b0, req.method), "owner")) {
        return runtime.json(res, 403, { error: "large request body requires a project owner" });
      }
      if (await runtime.handleEnrollment({ req, res, P, u, b0, inviteOnly: !!gate })) return;
      const auth = ownerAuth || (runtime.PUBLIC_ENDPOINTS.has(P)
        ? { ok: true, mode: ctx.AUTH_MODE, trusted: false }
        : await runtime.authenticate(req, runtime.authPath(u)));
      if (await runtime.handleInvite({ req, res, P, auth, b0 })) return;
      if (!auth.ok) return runtime.json(res, auth.code || 401, { error: auth.error || "unauthorized" });
      // #15466: a code-mode seat can fire many relay calls in one turn; the hub meters + records
      // each one here (the main listener only — the phone's public gate has its own limits).
      if (!gate) {
        const tool = toolFor(req.method, P);
        const seat = seatOf(auth, q, b0);
        if (seat && !skipHuman(auth)) {
          const card = cardOf(P, q, b0);
          const project = runtime.projectFromRequest(P, q, b0, req.method);
          const admission = ctx.relayMeter.admit(seat);
          if (!admission.ok) {
            ctx.relayMeter.record({ seat, tool, card, project, method: req.method, path: P, refused: true });
            return runtime.json(res, admission.code, { error: admission.error, retryAfter: admission.retryAfter });
          }
          ctx.relayMeter.record({ seat, tool, card, project, method: req.method, path: P });
        }
      }
      const authorization = runtime.authorize(auth, req.method, P, runtime.projectFromRequest(P, q, b0, req.method));
      if (!authorization.ok) return runtime.json(res, authorization.code || 403, { error: authorization.error || "forbidden" });
      runtime.signBody(auth, P, b0);
      if (gate && P === "/stream" && !gate.openStream(req, res)) return;
      if (req.method === "GET" && P === "/_op") {
        const o = opOutcomes.get(opKey(auth, q.id));
        return runtime.json(res, 200, o ? { status: o.status, code: o.code, body: o.body } : { status: "unknown" });
      }
      const op = req.method === "POST" ? opKey(auth, b0?._op) : null;
      const seen = op ? opOutcomes.get(op) : null;
      if (seen) return runtime.json(res, seen.code, seen.body);
      if (op) recordOpOutcome(res, op);
      const run = async () => {
        for (const route of routes) if (await route({ req, res, q, P, auth, ctx })) {
          if (req.method === "POST" && res.statusCode < 400 && CAPTURE_STATE_WRITES.has(P)) reconcileCaptureAvailability(ctx);
          return;
        }
        runtime.json(res, 404, { error: "not found" });
      };
      if (!ctx.leases || req.method !== "POST") return await run();
      const project = runtime.projectFromRequest(P, q, b0, req.method);
      // A second hub on the same database may have given the lease to another host.
      if (ctx.leases.policies.has(project)) await ctx.leases.view(project);
      return await withLease({ ctx, auth, path: P, input: b0, project, res }, run);
    } catch (error) {
      if (error.code === "stale_orchestrator") return runtime.json(res, 409, { code: error.code, error: error.message });
      runtime.json(res, 500, { error: String(error?.message || error) });
    }
  };
}

diagnostics.start();
const server = http.createServer(requestHandler(authRuntime, context));
const captureServiceUrl = readConfig().capture?.serviceUrl;
const captureRelayKey = process.env.CAPTURE_RELAY_KEY;
const captureRelay = createCaptureRelay({
  ...createCaptureRelayHub(context), enabled: !!captureRelayKey && !!captureServiceUrl,
  disabledReason: captureRelayKey ? "capture.serviceUrl is not set" : "CAPTURE_RELAY_KEY is not set",
  service: captureRelayKey && captureServiceUrl ? createCaptureRelayService({
    serviceUrl: captureServiceUrl, key: captureRelayKey, version: context.HUB_VERSION,
  }) : null,
});
server.once("listening", () => captureRelay.start());
server.once("close", () => { captureRelay.stop(); liveActivities.close(); });
server.listen(PORT, HOST, () => console.error(`[trantor] hub on http://${HOST}:${PORT} (auth: ${AUTH_MODE}; data: ${DATA})`));

if (process.env.RELAY_PUBLIC_PORT) {
  const publicPort = Number(process.env.RELAY_PUBLIC_PORT);
  const publicGate = createPublicGate({ diagnostics, canUpload: pubkey => {
    const identity = publicAuth.findIdentity(pubkey);
    return identity?.scopes.some(s => publicAuth.scopeAllows(identity, s.project, "write"));
  } });
  const publicServer = http.createServer(requestHandler(publicAuth, publicContext, publicGate));
  publicServer.listen(publicPort, "127.0.0.1", () => console.error(`[trantor] public hub on http://127.0.0.1:${publicServer.address().port} (auth: enforce)`));
}
