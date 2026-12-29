import { seatUsageProvider } from "../../lib/seat-usage-provider.mjs";
import { markKey } from "../card-rights.mjs";
import { leadMarks } from "../project-lead.mjs";
import { wakeApprovedCapture } from "../capture-handoff.mjs";
import { approveCapture } from "./intake.mjs";
import { keyUsageSnapshot } from "../key-usage.mjs";
import { CAPTURE_MODES, capturePolicy } from "../capture-approval.mjs";
import { refreshUsageWindowAges } from "../../lib/balances.mjs";
import { checkoutKey, collisionIdentity, levelFor } from "../../lib/overseer.mjs";
/* oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: These checks preserve the established request and provider-response compatibility boundary during a route-only extraction. */
import { nextReading, usedPercent } from "../../lib/usage-reading.mjs";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// /read's throttle state: the same window as /claim's, but a SEPARATE map — a read must never
// consume a claim's first-touch (or vice versa), and /claims must never list reads. #7972.
const fileReads = new Map();

function remoteEvidence(value, file) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 25).filter(row =>
    row && typeof row.repo === "string" && /^[\w.-]+\/[\w.-]+$/.test(row.repo) && row.repo.length <= 200 &&
    Number.isSafeInteger(row.number) && row.number > 0 &&
    typeof row.author === "string" && row.author.length > 0 && row.author.length <= 120 &&
    typeof row.url === "string" && row.url.length <= 2000 &&
    (row.url === "" || /^https:\/\/[^\s]+$/.test(row.url)) &&
    Array.isArray(row.files) && row.files.includes(file)
  ).map(row => ({ repo: row.repo.toLowerCase(), number: row.number, author: row.author,
    url: row.url, files: [file] }));
}

export async function routeAdmin({ req, res, q, P, auth, ctx }) {
  const {
    state, body, json, crossProjectGuard, touch, canon, filterReadable,
    appendEvent, overseer, ONLINE_MS, PEER_TTL_MS, pruneClaims, fileClaims,
    scopeAllows, duty, markDirty, HUB_VERSION, cmpSemver, prunePeers,
    filterDiscoverable, healthOf, now, canRead, AUTH_MODE, CLAIM_TTL_MS, subFp,
  } = ctx;
  const { overseerPolicy, overseerInputs, declaredCrewFor, peerKindOf } = overseer;
    if (req.method === "GET" && P === "/keys/usage") {
      if (AUTH_MODE !== "off" && !auth?.identity?.scopes?.some(s => s.project === "*" && s.role === "owner")) {
        return json(res, 403, { error: "global owner permission required" });
      }
      return json(res, 200, keyUsageSnapshot(state, now(), ONLINE_MS));
    }
    if (req.method === "POST" && P === "/unregister") {
      const b = await body(req);
      if (!b.session || !b.project) return json(res, 400, { error: "session and project required" });
      const peer = state.peers[b.session];
      if (peer && peer.project !== canon(b.project)) return json(res, 403, { error: "peer belongs to a different project" });
      const self = auth?.identity?.name === b.session && scopeAllows(auth.identity, b.project, "write");
      const owner = scopeAllows(auth?.identity, b.project, "owner") && (!peer || peer.kind === "agent");
      if (AUTH_MODE !== "off" && !self && !owner) {
        return json(res, 403, { error: "only the session itself or a project owner removing an agent can unregister its peer" });
      }
      if (b.runnerId && peer?.runnerId !== b.runnerId) return json(res, 200, { ok: true, removed: false });
      // A dispatch can arrive between the runner's last peek and this request.
      if (b.retiring === true && (peer?.phase === "working" || ctx.seatHasOpenContract(b.session))) {
        return json(res, 409, { error: "seat has work", ok: false });
      }
      if (peer?.unmerged?.commits?.length) {
        peer._on = false; peer.lastSeen = 0; peer.status = b.retiring ? "retired" : "offline";
        peer.phase = b.retiring ? "retired" : "offline"; peer.phaseSince = now();
      } else delete state.peers[b.session];
      markDirty();
      await ctx.liveActivities?.peerChanged(b.session);
      return json(res, 200, { ok: true, removed: !!peer });
    }
    if (req.method === "POST" && P === "/register") {
      const b = await body(req);
      const cpg = crossProjectGuard(auth, P, b);
      if (!cpg.ok) return json(res, cpg.code, { error: cpg.error });
      if (b.session && !ctx.canUseInboxSession(auth, b.session)) return json(res, 403, { error: "session must match signer" });
      touch(b.session, b.status, b.project, b.hookVersion, auth, b.machine);
      // WHO is this, really: the LLM brand + the exact model currently loaded. These runner-owned
      // fields persist with the peer so an idle seat survives a hub restart without another turn.
      const pr = state.peers[b.session];
      markKey(ctx, auth, b);
      if (pr && b.gitRoot) {
        pr.gitRoot = String(b.gitRoot).slice(0, 2000);
        state.overseerState ??= {};
        state.overseerState.roots ??= {};
        state.overseerState.roots[b.session] = pr.gitRoot;
        markDirty();
      }
      // #6148: WHAT a session is rides its peer row (kind "genesis" = the CLI's brief-poster,
      // "agent" = a crew seat) — /peers hands it to the app so the seat strip can tell them apart.
      if (pr) { if (b.model) pr.model = String(b.model).slice(0, 80); if (b.llm) pr.llm = String(b.llm).slice(0, 40); if (b.kind) pr.kind = String(b.kind).slice(0, 40); }
      // Hooks and MCP beats share the runner's session name; only the runner may rotate or clear its account binding.
      const fromRunner = typeof b.persona === "string" && b.persona.length > 0 && typeof b.agent === "string" && b.agent.length > 0;
      if (pr && fromRunner && typeof b.runnerId === "string") pr.runnerId = b.runnerId.slice(0, 80);
      if (pr && fromRunner && typeof b.adapterVersion === 'string' && /^[a-zA-Z0-9._-]{1,80}$/.test(b.adapterVersion)) {
        pr.adapterVersion = b.adapterVersion;
        markDirty();
      }
      if (pr && fromRunner && Object.hasOwn(b, 'accountIdentity')) {
        const identity = b.accountIdentity;
        const provider = typeof identity?.provider === "string" && /^[a-z0-9-]{1,60}$/.test(identity.provider) ? identity.provider : 'unknown';
        const subject = typeof identity?.subject === "string" && /^s-[a-f0-9]{32}$/.test(identity.subject) ? identity.subject : null;
        pr.accountIdentity = { provider, subject, reason: subject ? null : `subject_unavailable:${provider}` };
        markDirty();
      }
      // #7749: the runner's live turn phase (working/idle/cut/stalled/parked) + its start ride the
      // presence row, so /peers answers "what is the seat doing now" without inferring it from durations.
      if (pr && b.phase) {
        const phase = String(b.phase).slice(0, 20);
        pr.phaseSince = Number(b.phaseSince) || (pr.phase === phase ? pr.phaseSince : 0) || now();
        pr.phase = phase;
      }
      await ctx.liveActivities?.peerChanged(b.session);
      // #8723: memory rows (quiet past PEER_TTL_MS) are internal state — a peer listing never shows them.
      return json(res, 200, { ok: true, session: b.session, peers: Object.keys(state.peers).filter(s => (state.peers[s]?.lastSeen || 0) >= now() - PEER_TTL_MS) });
    }
    if (req.method === "POST" && P === "/status") {
      const b = await body(req);
      if (b.session && !ctx.canUseInboxSession(auth, b.session)) return json(res, 403, { error: "session must match signer" });
      touch(b.session, b.status ?? "", b.project, b.hookVersion, auth);
      await ctx.liveActivities?.peerChanged(b.session);
      return json(res, 200, { ok: true });
    }
    // Single-peer lookup, including the read receipt (how far this session's inbox has actually been
    // handed over). Kept out of /peers, which feeds the dashboard and wants presence, not delivery state.
    // Does NOT touch(), so asking about a peer can never make it look alive.
    if (req.method === "GET" && P === "/peer") {
      const p = state.peers[q.session];
      if (!p) return json(res, 404, { error: "unknown peer" });
      if (!canRead(auth, p.project || "")) return json(res, 404, { error: "unknown peer" });
      return json(res, 200, { session: q.session, project: p.project || "", lastSeen: p.lastSeen || 0,
        online: p._on === true, deliveredUpTo: p.deliveredUpTo || 0 });
    }
    // --- Handoff storm guard (server-side, version-independent) ---
    // OLD hooks re-fired a handoff every few minutes (the example-project-c storm: 9 handoffs in 49
    // min, each spawning a Terminal window). The hub rate-limits per (project, session): a fresh
    // handoff within the cooldown is refused, so an updated client DEFERS the spawn; force passes.
    if (req.method === "POST" && P === "/handoff") {
      const b = await body(req);
      const proj = canon(String(b.project || "").slice(0, 80));
      const session = String(b.session || "").slice(0, 120);
      if (!proj || !session) return json(res, 400, { error: "project and session required" });
      const cooldownMs = (Number(b.cooldownSec) > 0 ? Number(b.cooldownSec) : 300) * 1000;
      const ts = now();
      const recent = state.handoffLog.filter(h => h.project === proj && h.session === session && (ts - h.ts) < cooldownMs);
      if (!b.force && recent.length) {
        const last = recent[recent.length - 1];
        return json(res, 200, { ok: true, allow: false, reason: "storm-guard", lastTs: last.ts, sinceSec: Math.round((ts - last.ts) / 1000), cooldownSec: cooldownMs / 1000 });
      }
      state.handoffLog.push({ project: proj, session, ts, trigger: String(b.trigger || "").slice(0, 20), id: String(b.id || "").slice(0, 80), forced: !!b.force });
      if (state.handoffLog.length > 500) state.handoffLog.splice(0, state.handoffLog.length - 500);
      markDirty();
      appendEvent("handoff.written", proj, auth?.identity?.name || session, { handoffId: String(b.id || "").slice(0, 80), trigger: String(b.trigger || "").slice(0, 20), forced: !!b.force });
      return json(res, 200, { ok: true, allow: true });
    }
    if (req.method === "GET" && P === "/handoffs") {
      const proj = q.project ? canon(String(q.project).slice(0, 80)) : "";
      const lim = Math.min(200, Number(q.limit) || 50);
      const rows = filterReadable(auth, state.handoffLog.filter(h => !proj || h.project === proj), h => h.project).slice(-lim).reverse();
      return json(res, 200, { handoffs: rows });
    }
    // --- file claims: shared-resource awareness (the "two sessions, one file" problem) ----------
    // A claim says "this session touched this file moments ago": the PreToolUse hook posts one
    // BEFORE every file edit and the response carries any live claims by OTHER sessions, so an
    // orchestrator learns of a collision before the edit lands. Ephemeral like presence BY DESIGN.

    if (req.method === "GET" && P === "/policy") {
      const policy = overseerPolicy();
      const links = policy.links.filter(link => !auth?.identity ||
        (link.projects || []).some(project => scopeAllows(auth.identity, project, "read")));
      return json(res, 200, { ...policy, links, capture: capturePolicy(state), captureLocked: [...(ctx.leases?.policies.keys() || [])] });
    }
    if (req.method === "POST" && P === "/policy") {
      const b = await body(req);
      const p = state.orgPolicy && typeof state.orgPolicy === "object" ? state.orgPolicy : {};
      p.autonomy = { ...(p.autonomy || {}) };
      p.links = Array.isArray(p.links) ? p.links : [];
      if (b.autonomy && typeof b.autonomy === "object") {
        for (const [proj, lvl] of Object.entries(b.autonomy)) {
          const n = Number(lvl);
          if ([1, 2, 3, 4].includes(n)) p.autonomy[canon(String(proj).slice(0, 80))] = n;
        }
      }
      if (b.link && Array.isArray(b.link.projects) && b.link.projects.length >= 2 && b.link.reason) {
        const projects = b.link.projects.slice(0, 4).map(x => canon(String(x).slice(0, 80))).sort();
        const key = projects.join(" ");
        if (!p.links.some(l => (l.projects || []).slice().sort().join(" ") === key)) {
          p.links.push({ projects, reason: String(b.link.reason).slice(0, 140),
            declaredBy: auth?.identity?.name || String(b.by || ""), ts: now() });
        }
      }
      // Unlink is link's inverse (#5397 shipped the app's Unlink button before this existed —
      // a declared codependency the operator can make, they must also be able to unmake).
      if (b.unlink && Array.isArray(b.unlink.projects) && b.unlink.projects.length >= 2) {
        const key = b.unlink.projects.slice(0, 4).map(x => canon(String(x).slice(0, 80))).sort().join(" ");
        p.links = (p.links || []).filter(l => (l.projects || []).slice().sort().join(" ") !== key);
      }
      // #17737: { open: { <project>: true | false } }
      if (b.open && typeof b.open === "object") {
        const open = new Set(Array.isArray(p.open) ? p.open : []);
        for (const [proj, on] of Object.entries(b.open)) {
          const k = canon(String(proj).slice(0, 80));
          if (!k || k === "*" || (on !== true && on !== false)) return json(res, 400, { error: "open takes a project name and true or false" });
          if (on) open.add(k); else open.delete(k);
        }
        p.open = [...open];
      }
      if (b.capture && typeof b.capture === "object") {
        p.capture = { ...(p.capture || {}) };
        for (const [proj, mode] of Object.entries(b.capture)) {
          const k = canon(String(proj).slice(0, 80));
          if (!k || k === "*" || !CAPTURE_MODES.includes(mode)) return json(res, 400, { error: "capture policy takes a project name and ask, auto or roster" });
          if (mode !== "ask" && ctx.leases?.policies.has(k)) return json(res, 409, { error: `${k} has a stand-in orchestrator, which only works tickets you approve. It stays on ask.` });
          p.capture[k] = mode;
        }
      }
      state.orgPolicy = p;
      for (const [project, mode] of Object.entries(b.capture || {})) {
        if (mode !== "auto") continue;
        const key = canon(String(project).slice(0, 80));
        const by = `policy:auto by ${auth?.identity?.name || String(b.by || "operator")}`;
        const waiting = state.tasks.filter(t => t.project === key && t.needsApproval === true);
        for (const card of waiting) approveCapture(ctx, card.id, by, { wake: false });
        wakeApprovedCapture(ctx, key, waiting.map(card => card.id));
      }
      markDirty();
      return json(res, 200, { ok: true, ...overseerPolicy(), capture: capturePolicy(state) });
    }
    if (req.method === "POST" && P === "/duty/failure") {
      const b = await body(req);
      if (!ctx.isDutyIdentity(auth)) return json(res, 403, { error: "only the configured duty seat may report duty failures" });
      if (!["relay-403", "skipped-nudge"].includes(b.kind)) return json(res, 400, { error: "kind must be relay-403 or skipped-nudge" });
      const result = duty.recordFailure({ project: b.project, recipient: b.recipient, kind: b.kind, detail: b.detail });
      return json(res, result.ok ? 200 : 400, result);
    }
    // What a session arriving on <project> needs to know: its autonomy level, who else is live,
    // which files are in flight, which projects are declared codependent, current collisions.
    if (req.method === "GET" && P === "/overseer/status") {
      // The Overseer view's backbone: is the watcher ALIVE, and what is it watching right now.
      // `warnings` is the LIVE detection result from the last tick (pre-dedup), not the event log —
      // the log answers "what did it do", this answers "what does it see".
      const pol = overseerPolicy();
      const cutoff = now() - ONLINE_MS;
      const livePeers = Object.entries(state.peers).filter(([, v]) => v.lastSeen > cutoff);
      pruneClaims();
      return json(res, 200, {
        engine: !!overseer.engine?.detectCollisions,
        lastTickTs: overseer.lastTick,
        tickMs: overseer.OVERSEER_TICK_MS,
        clearMs: overseer.OVERSEER_CLEAR_MS,
        dutySession: duty.session || "",
        dutyFailures: duty.dutyFailures(),
        // The signal nothing could see: the hub knew duty was holding escalations it never consumed,
        // but neither `trantor doctor` nor the operator had a way to ask. Exposing beating/consuming
        // SEPARATELY is the point — "up and stuck" and "crashed" need different fixes and are
        // indistinguishable from a single online flag.
        duty: duty.dutyLiveness ? duty.dutyLiveness() : null,
        watching: {
          sessions: livePeers.length,
          projects: new Set(livePeers.map(([, v]) => v.project).filter(Boolean)).size,
          claims: fileClaims.size,
          links: pol.links.length,
        },
        autonomy: pol.autonomy,
        links: pol.links,
        // `since` turns a detection into a duration — "standing 4h" reads very differently from
        // "just started", and that distinction is the whole point of episode-based warning.
        warnings: overseer.lastCollisions.map(c => ({ ...c, since: c.since || 0 })),
        standing: overseer.active.size,
      });
    }
    if (req.method === "GET" && P === "/overseer/context") {
      const proj = canon(String(q.project || "").slice(0, 80));
      if (!proj) return json(res, 400, { error: "project required" });
      const pol = overseerPolicy();
      const level = overseer.engine?.levelFor ? overseer.engine.levelFor(proj, pol.autonomy) : (pol.autonomy[proj] ?? pol.autonomy["*"] ?? 2);
      const links = pol.links.filter(l => (l.projects || []).includes(proj));
      const linked = new Set(links.flatMap(l => l.projects).filter(x => x !== proj));
      const cutoff = now() - ONLINE_MS;
      const peersOut = Object.entries(state.peers)
        .filter(([, v]) => v.lastSeen > cutoff && (v.project === proj || linked.has(v.project)))
        .map(([session, v]) => ({ session, project: v.project || "", llm: v.llm || "", model: v.model || "", status: v.status || "" }));
      pruneClaims();
      const inflight = [...fileClaims.values()].filter(c => c.project === proj)
        .map(c => ({ file: c.file, session: c.session, agoSec: Math.round((now() - c.ts) / 1000) }));
      let warnings = [];
      try {
        warnings = (overseer.engine?.detectCollisions ? overseer.engine.detectCollisions(overseerInputs()) : [])
          .filter(c => c.project === proj || c.projects?.includes(proj) || linked.has(c.project));
        // #5760: a declared crew is the NORMAL state of a project, not a collision — the tick
        // loop drops crew-only sets before they ever become episodes, and this live view must
        // agree with it: the SessionStart hook narrates exactly these lines, so a crew-only leak
        // here would re-wake every booting seat into a metered turn for no membership change.
        warnings = warnings.filter(c => !(c.kind === "same-project-sessions" && overseer.sameProject?.sameProjectDecision &&
          overseer.sameProject.sameProjectDecision({
            current: c.sessions,
            declaredCrew: declaredCrewFor(c.project, c.gitRoot),
            now: now(),
          }).reason === "crew-only"));
        // The record line reports DURATION ("standing for 6h"), never a count of warnings. Episode
        // identity is project+kind+files, exactly as the tick loop keys it, so this view says the
        // same thing the warning did  for every kind, not just same-project (#7029).
        for (const c of warnings) {
          const ep = overseer.active.get(c.kind === "same-project-sessions" ? `${checkoutKey(c)} ${c.kind}` : collisionIdentity(c));
          if (!ep) continue;
          c.since = ep.since;
          const label = c.kind === "same-project-sessions" ? "same-project" : "standing";
          if (overseer.sameProject?.durationLabel) c.detail = `${c.detail || ""} (${label} for ${overseer.sameProject.durationLabel(now() - ep.since)})`.trim();
        }
      } catch {}
      return json(res, 200, { level, links: links.map(l => ({ projects: l.projects, reason: l.reason })), peers: peersOut, inflight, warnings });
    }
    if (req.method === "POST" && P === "/orchestrator/switch-progress") {
      const b = await body(req);
      const project = canon(b.project);
      const stages = ["writing handoff", "waiting for turn", "stopping", "starting claude", "starting codex", "recap confirmed", "rolled back", "failed"];
      if (!project || !stages.includes(b.stage) || !["claude", "codex"].includes(b.agent)) {
        return json(res, 400, { error: "project, switch stage and agent required" });
      }
      if (AUTH_MODE !== "off" && !scopeAllows(auth?.identity, project, "write")) return json(res, 403, { error: "forbidden" });
      appendEvent("orchestrator.switch", project, auth.identity?.name || "", {
        stage: b.stage, agent: b.agent, model: String(b.model || "").slice(0, 200),
        reason: String(b.reason || "").slice(0, 1000), rollback: b.rollback === true,
        restoredAgent: b.restoredAgent === "claude" || b.restoredAgent === "codex" ? b.restoredAgent : "",
      });
      return json(res, 200, { ok: true });
    }
    // Ordinary claims retain temporary supersession; an explicit switch permanently retires old instances.
    // Only the same durable identity or the owner may supersede them.
    if (req.method === "POST" && ["/instance/supersede", "/instance/unretire"].includes(P)) {
      const b = await body(req);
      const name = String(b.name || "").slice(0, 200);
      const except = String(b.exceptInstanceId || "").slice(0, 200);
      if (!name) return json(res, 400, { error: "name required" });
      const restoring = P === "/instance/unretire";
      if ((restoring || b.retirementId !== undefined) &&
          (typeof b.retirementId !== "string" || !b.retirementId || b.retirementId.length > 200)) {
        return json(res, 400, { error: "retirementId must be a nonempty string of at most 200 characters" });
      }
      if (b.exceptInstanceIds !== undefined && (!Array.isArray(b.exceptInstanceIds) ||
          b.exceptInstanceIds.length > 100 || b.exceptInstanceIds.some(id => typeof id !== "string" || !id || id.length > 200))) {
        return json(res, 400, { error: "exceptInstanceIds must be at most 100 instance ids" });
      }
      const spared = new Set([except, ...(b.exceptInstanceIds || [])]);
      if (AUTH_MODE !== "off") {
        const sameIdentity = auth?.identity && String(auth.identity.name || "") === name;
        const isOwner = scopeAllows(auth?.identity, "", "owner");
        if (!sameIdentity && !isOwner && AUTH_MODE === "enforce") return json(res, 403, { error: "forbidden" });
      }
      let flipped = 0;
      for (const rec of Object.values(state.instances || {})) {
        if (restoring) {
          if (rec.name !== name || !rec.retired || rec.retirementId !== b.retirementId) continue;
          delete rec.retired; delete rec.retirementId;
          rec.superseded = false; rec.supersededBy = "";
          flipped++;
          continue;
        }
        if (rec.name !== name || (rec.superseded && b.permanent !== true)) continue;
        if (spared.has(rec.instanceId)) continue;
        rec.superseded = now(); rec.supersededBy = except || "";
        if (b.permanent === true && !rec.retired) {
          rec.retired = true;
          if (b.retirementId) rec.retirementId = b.retirementId;
        }
        flipped++;
      }
      if (flipped) markDirty();
      return json(res, 200, { ok: true, [restoring ? "unretired" : "superseded"]: flipped });
    }
    if (req.method === "POST" && P === "/overseer/duty") {
      const b = await body(req);
      if (b.session === undefined) return json(res, 400, { error: "session required (send \"\" to clear the duty seat)" });
      const session = String(b.session).slice(0, 120);
      duty.setSession(session);
      return json(res, 200, { ok: true, dutySession: duty.session });
    }
    if (req.method === "POST" && P === "/overseer/narrate") {
      const b = await body(req);
      const index = state.events.findIndex(e => e.id === Number(b.eventId) && e.type === "overseer.warn");
      if (index < 0) return json(res, 404, { error: "no such overseer.warn event" });
      const ev = state.events[index];
      state.events[index] = { ...ev, narrated: true, narration: String(b.text || "").slice(0, 300) };
      markDirty();
      return json(res, 200, { ok: true });
    }
    if (req.method === "GET" && P === "/holds") {
      const rows = overseer.listHolds().filter(h => (!q.project || h.project === canon(q.project)) && (!q.status || h.status === q.status));
      return json(res, 200, { holds: filterReadable(auth, rows, h => h.project) });
    }
    if (req.method === "POST" && P === "/hold/decide") {
      const b = await body(req);
      const hold = overseer.listHolds().find(h => h.id === Number(b.id));
      if (!hold) return json(res, 404, { error: "hold expired or not found" });
      if (AUTH_MODE !== "off" && !scopeAllows(auth?.identity, hold.project, "approver")) return json(res, 403, { error: "operator permission required" });
      if (b.status !== "go" && b.status !== "nogo") return json(res, 400, { error: "status must be go or nogo" });
      const decided = overseer.decideHold(hold.id, b.status, auth?.identity?.name || "operator");
      return decided ? json(res, 200, { ok: true, hold: decided }) : json(res, 409, { error: "hold already decided" });
    }
    if (req.method === "POST" && (P === "/claim" || P === "/hold/check")) {
      const b = await body(req);
      const proj = canon(String(b.project || "").slice(0, 80));
      const file = String(b.file || "").slice(0, 400);
      const session = String(b.session || "").slice(0, 120);
      if (!proj || !file || !session) return json(res, 400, { error: "project, file and session required" });
      if (auth?.identity && session !== auth.identity.name) return json(res, 403, { error: "session must match signer" });
      const gitRoot = String(b.gitRoot || state.peers[session]?.gitRoot || state.overseerState?.roots?.[session] || "").slice(0, 2000);
      pruneClaims();
      const key = `${checkoutKey({ project: proj, gitRoot })}\u0000${file}\u0000${session}`;
      const mine = fileClaims.get(key);
      const conflicts = [...fileClaims.values()]
        .filter(c => checkoutKey(c) === checkoutKey({ project: proj, gitRoot }) && c.file === file && c.session !== session)
        .map(c => ({ session: c.session, ts: c.ts, agoSec: Math.round((now() - c.ts) / 1000) }));
      const remote = P === "/hold/check" && b.remote === undefined
        ? (mine?.remote || []) : remoteEvidence(b.remote, file);
      fileClaims.set(key, { project: proj, file, session, gitRoot, ts: now(), remote });
      touch(session, undefined, undefined, undefined, auth);
      if (gitRoot) {
        state.peers[session].gitRoot = gitRoot;
        state.overseerState ??= {};
        state.overseerState.roots ??= {};
        state.overseerState.roots[session] = gitRoot;
      }
      // Repeated checks refresh the claim without repeating its conflict event.
      if (!mine) appendEvent("file.claim", proj, session, { file });
      if (!mine && conflicts.length) appendEvent("file.conflict", proj, session, { file, with: conflicts.map(c => c.session) });
      overseer.overseerTick();
      const hold = overseer.holdFor(proj, file, session, gitRoot);
      const level = levelFor(proj, overseer.overseerPolicy().autonomy);
      return json(res, 200, { ok: true, conflicts: level >= 2 ? conflicts : [], level, hold, ttlMs: CLAIM_TTL_MS });
    }
    if (req.method === "GET" && P === "/claims") {
      pruneClaims();
      const proj = q.project ? canon(String(q.project).slice(0, 80)) : "";
      const rows = filterReadable(auth, [...fileClaims.values()].filter(c => !proj || c.project === proj), c => c.project)
        .map(c => ({ ...c, agoSec: Math.round((now() - c.ts) / 1000) }))
        .sort((a, b) => b.ts - a.ts);
      return json(res, 200, { claims: rows });
    }
    // A read says "a person opened this file" (CodeGraph blueprint §4.3, card 6 of 9) — the one
    // human-read signal the Unread lens is built on. Same shape and window as /claim: the FIRST
    // post for (project, file, session) inside the claim TTL emits the event, repeats stay quiet.
    // `session` is the desktop app's own id, never a seat's, so the event means what the lens needs.
    if (req.method === "POST" && P === "/read") {
      const b = await body(req);
      const proj = canon(String(b.project || "").slice(0, 80));
      const file = String(b.file || "").slice(0, 400);
      const session = String(b.session || "").slice(0, 120);
      const seat = String(b.seat || "").slice(0, 120);
      if (!proj || !file || !session) return json(res, 400, { error: "project, file and session required" });
      // a person's app reads under an id of its own, an agent only as itself
      if (auth?.identity && auth.identity.kind !== "human" && session !== auth.identity.name) return json(res, 403, { error: "session must match signer" });
      const cut = now() - CLAIM_TTL_MS;
      for (const [k, r] of fileReads) if (r.ts < cut) fileReads.delete(k);
      const key = `${proj} ${file} ${session}`;
      const mine = fileReads.get(key);
      fileReads.set(key, { project: proj, file, session, ts: now() });
      if (!mine) appendEvent("file.read", proj, session, { file, seat });
      return json(res, 200, { ok: true, ttlMs: CLAIM_TTL_MS });
    }
    if (req.method === "GET" && P === "/peers") {
      prunePeers();
      const cutoff = now() - ONLINE_MS;
      const ttlCut = now() - PEER_TTL_MS;   // #8723: memory rows are for declaredCrewFor + duty only, never a listing
      const readableCards = filterReadable(auth, state.tasks, card => card.project || "");
      const currentCard = (session, project) => {
        const card = readableCards.filter(row => row.assignee === session && row.project === project &&
          ["doing", "blocked", "testing"].includes(row.status))
          .sort((a, b) => (b.updated || 0) - (a.updated || 0) || b.id - a.id)[0];
        if (!card) return null;
        const { id, title, status, assignee, updated } = card;
        return { id, project, title, status, assignee, updated };
      };
      const peerRows = filterDiscoverable(auth, Object.entries(state.peers), ([, v]) => v.project || "").filter(([, v]) => (v.lastSeen || 0) >= ttlCut);
      const leadMark = leadMarks(ctx);
      return json(res, 200, { hubVersion: HUB_VERSION, authMode: AUTH_MODE, peers: peerRows.map(([s, v]) => ({ session: s, lastSeen: v.lastSeen, online: v.lastSeen > cutoff, status: v.status || "", health: healthOf(v.status), project: v.project || "", phase: v.phase || "", phaseSince: v.phaseSince || 0,
        provider: seatUsageProvider({ session: s, llm: v.llm, agent: v.agent }),
        currentCard: currentCard(s, v.project),
        pubkey: v.pubkey || "", identity: v.identity || null, authWarning: v.authWarning || "",
        lead: leadMark(s, v),
        kind: peerKindOf(v),   // #8723 bounce-3: same resolver declaredCrewFor reads — never a roster-only answer
        llm: v.llm || "", model: v.model || "", machine: v.machine || undefined, adapterVersion: v.adapterVersion || null, hookVersion: v.hookVersion || "", staleHooks: !!(v.lastSeen > cutoff && v.hookVersion && HUB_VERSION && cmpSemver(v.hookVersion, HUB_VERSION) < 0) })) });
    }
    // --- Provider balances (prepaid credit) ---
    // The hub runs under launchd with no provider keys, so it can't fetch balances itself. Env-having
    // clients (the `trantor balances` CLI, the SessionStart hook) fetch + POST a snapshot here; the hub
    // just caches the last-known snapshot and serves it to the dashboard. Latest writer wins.
    if (req.method === "POST" && P === "/balances") {
      const b = await body(req);
      const entries = Array.isArray(b.balances) ? b.balances.slice(0, 30) : [];
      const ts = (Number.isFinite(b.ts) && b.ts > 0) ? Math.floor(b.ts) : now();
      const by = String(b.by || "").slice(0, 120);
      // only accept a newer snapshot (avoid an older session clobbering a fresh push)
      if (ts >= (state.balances?.ts || 0)) { state.balances = { ts, by, entries }; markDirty(); }
      // Per-machine copy: two Macs on one hub each keep their own providers and profile.
      const machine = String(b.machine || "").trim().slice(0, 60);
      if (machine) {
        const byM = (state.balancesByMachine ||= {});
        const priorKey = Object.keys(byM).find(k => k.toLowerCase() === machine.toLowerCase());
        const priorTs = priorKey ? (byM[priorKey]?.ts || 0) : 0;
        if (ts >= priorTs) {
          if (priorKey && priorKey !== machine) delete byM[priorKey];
          const prof = (b.profile && typeof b.profile === "object" && !Array.isArray(b.profile)) ? Object.fromEntries(Object.entries(b.profile).slice(0, 30)) : {};
          byM[machine] = { ts, by, entries, profile: prof };
          const keys = Object.keys(byM);
          if (keys.length > 20) for (const k of keys.sort((x, y) => byM[x].ts - byM[y].ts).slice(0, keys.length - 20)) delete byM[k];
          markDirty();
        }
      }
      return json(res, 200, { ok: true });
    }
    // USAGE v2: the Claude statusline sidechannel. Claude Code >=2.1.80 pipes rate_limits into the
    // statusLine command every turn; hooks/statusline.mjs forwards it here (floored 15s client-side).
    // The live windows PATCH the cached snapshot — free usage between `trantor balances` runs — and
    // the poller can skip Claude while liveTs is fresh (the OAuth endpoint 429s under polling).
    if (req.method === "POST" && P === "/usage/claude") {
      const b = await body(req);
      const win = (w, name) => usedPercent(w?.used_percentage ?? w?.utilization) != null
        ? { name, usedPct: usedPercent(w.used_percentage ?? w.utilization), resetsAt: w.resets_at ?? null } : null;
      const wins = [["fiveHour", "5h"], ["sevenDay", "7d"], ["fable", "Fable"]]
        .map(([k, n]) => win(b[k], n)).filter(Boolean);
      // The statusline's prompt_cache stats ride along (or alone) and land on the same Claude entry.
      const pcIn = b.promptCache;
      const pcNum = (v) => (Number.isFinite(v) ? v : null);
      const pc = (pcIn && pcIn instanceof Object && !Array.isArray(pcIn)) ? {
        warm: pcIn.warm === true, hitRatio: pcNum(pcIn.hitRatio), requests: pcNum(pcIn.requests), misses: pcNum(pcIn.misses),
        ttl: pcIn.ttl === "1h" || pcIn.ttl === "5m" ? pcIn.ttl : null, recacheTokensIfCold: pcNum(pcIn.recacheTokensIfCold),
        lastMissCause: pcIn.lastMissCause ? String(pcIn.lastMissCause).slice(0, 40) : null,
      } : null;
      if (!wins.length && !pc) return json(res, 400, { error: "no usable windows" });
      const patchSnaps = [(state.balances ||= { ts: 0, by: "", entries: [] })];
      const machine = String(b.machine || "").trim().slice(0, 60);
      if (machine) {
        const byM = (state.balancesByMachine ||= {});
        const key = Object.keys(byM).find(k => k.toLowerCase() === machine.toLowerCase()) || machine;
        patchSnaps.push((byM[key] ||= { ts: now(), by: "", entries: [], profile: {} }));
      }
      const claudeEntry = (snap) => {
        let c = snap.entries.find(x => x.provider === "claude");
        if (!c) { c = { provider: "claude", label: "Claude", kind: "windows", ok: true, windows: [] }; snap.entries.push(c); }
        return c;
      };
      const e = claudeEntry(patchSnaps[patchSnaps.length - 1]);   // dedupe against the most specific copy
      // Same-value posts inside 30s are dropped (the statusline ticks ~3x/sec while streaming).
      const sig = JSON.stringify([wins, pc]);
      if (wins.length && e._liveSig === sig && now() - (e.liveTs || 0) < 30_000) return json(res, 200, { ok: true, deduped: true });
      const dated = Number(b.observedAt) > 0;
      const observedAt = dated ? Math.min(Number(b.observedAt), now()) : now();
      for (const snap of patchSnaps) {
        const t = claudeEntry(snap);
        for (const w of wins) {
          const patched = { ...w, observedAt, ageMs: 0, stale: false };
          const at = (t.windows ||= []).findIndex(x => x.name === w.name);
          if (at < 0) t.windows.push(patched);
          else t.windows[at] = nextReading(t.windows[at], { ...t.windows[at], ...patched }, { canConfirm: dated });
        }
        // Only live windows stamp liveTs: a cache-only post must not make the OAuth poller skip Claude.
        if (wins.length) { t.ok = true; t.liveTs = now(); t._liveSig = sig; t.liveSource = "statusline"; }
        if (pc) t.promptCache = { ...pc, ts: observedAt };
      }
      markDirty();
      return json(res, 200, { ok: true, windows: wins.length });
    }
    if (req.method === "GET" && P === "/balances") {
      let cfg = {}; try { cfg = JSON.parse(readFileSync(join(homedir(), ".agent-bus", "config.json"), "utf8")); } catch {}
      const low = { USD: 5, CNY: 35, EUR: 5, ...(cfg.lowBalance || {}) };
      const lowQuotaPct = typeof cfg.lowQuotaPct === "number" ? cfg.lowQuotaPct : 15;
      const lowOf = e => !e.ok ? false : (e.kind === "quota"
        ? (e.remainingPct != null && e.remainingPct < lowQuotaPct)
        : (e.remaining != null && e.remaining < (low[e.currency] ?? low.USD ?? 5)));
      const ALIAS = { kimi: "moonshot", moonshot: "moonshot", glm: "zhipu", zai: "zhipu", zhipu: "zhipu" };
      const canonP = p => ALIAS[p] || p;
      // ?machine=X serves that machine's own snapshot and profile; otherwise the legacy latest.
      const reqMachine = q.machine ? String(q.machine).trim().slice(0, 60) : "";
      const byM = state.balancesByMachine || {};
      const mSnap = reqMachine
        ? (byM[reqMachine] || Object.entries(byM).find(([k]) => k.toLowerCase() === reqMachine.toLowerCase())?.[1] || null)
        : null;
      const snap = mSnap || state.balances;
      let prof = {};
      if (mSnap?.profile && Object.keys(mSnap.profile).length) prof = mSnap.profile;
      else { try { prof = JSON.parse(readFileSync(join(homedir(), ".agent-bus", "profile.json"), "utf8")).providers || {}; } catch {} }
      const profByCanon = {}; for (const [p, v] of Object.entries(prof)) profByCanon[canonP(p)] = v;
      const detectedCli = new Set(["claude", "codex", "agy"]);
      const detectedRow = e => detectedCli.has(e.provider) || (e.provider === "kimi" && e.via === "oauth");
      // API-key rows remain profile-scoped so a stray ambient key never appears. Claude and Codex
      // arrive only after the client registry detects their binary, auth artifact and probe — a
      // missing quota declaration must not hide those machine-login rows from the bottom bar. A
      // prepaid entry that ERRORED but is a subscription per profile is really one (401 expected).
      const isSub = (t) => !!t && t !== "api";   // capped-sub / high-sub → a subscription (nothing to refill)
      const nowMs = now();
      const entries = (snap?.entries || []).filter(e => detectedRow(e) || profByCanon[canonP(e.provider)]).map(e => {
        const pv = profByCanon[canonP(e.provider)];
        if (!e.ok && isSub(pv?.tier)) return { provider: e.provider, label: e.label, kind: "subscription", plan: pv.plan, ok: true, remaining: null, low: false };
        const { subject: _subject, billingSubject: _billingSubject, ...entry } = e;
        const aged = Array.isArray(entry.windows) ? refreshUsageWindowAges(entry, nowMs) : entry;
        return { ...aged, low: lowOf(e) };
      });
      // List configured non-CLI subscriptions not already fetched. Claude/Codex may only come from
      // live registry detection above; a stale profile declaration cannot manufacture either row.
      const known = new Set(entries.map(e => canonP(e.provider)));
      const subs = Object.entries(prof)
        .filter(([p, v]) => !detectedCli.has(p) && isSub(v?.tier) && !known.has(canonP(p)))
        .map(([p, v]) => ({ provider: p, label: p, kind: "subscription", plan: v.plan, ok: true, remaining: null, low: false }));
      return json(res, 200, { ts: snap?.ts || 0, by: snap?.by || "", thresholds: low,
        entries: [...entries, ...subs], lowCount: entries.filter(e => e.low).length, stale: (now() - (snap?.ts || 0)) > 6 * 3600e3 });
    }
    // Rebuild cc-subagent notional cards for a project from recomputed on-disk transcript costs
    // (`trantor recost`). REPLACES the project's existing cc-subagent cards with the supplied set so the
    // dashboard reflects the real, recoverable notional instead of stale/contaminated values. Each entry
    // is guarded again server-side (implausible → null) so a bad client can't reintroduce inflation.
    if (req.method === "POST" && P === "/subagent-recost") {
      const b = await body(req);
      const incoming = Array.isArray(b.entries) ? b.entries : [];
      // Group by CANONICAL project (so alias lanes — example-nested→example-container.invalid, example-project-h→
      // example-project-a — merge instead of clobbering), then by fingerprint within each lane. All in ONE
      // request so the per-lane replace is atomic. Each entry's bad cost is guarded out (counted, not billed).
      const byProj = new Map();
      for (const e of incoming) {
        const proj = canon(String(e.project || "").slice(0, 80)); if (!proj) continue;
        const title = String(e.title || "").slice(0, 200); if (!title) continue;
        if (!byProj.has(proj)) byProj.set(proj, new Map());
        const fpMap = byProj.get(proj); const fp = subFp(title);
        let g = fpMap.get(fp);
        if (!g) { g = { title, costUsd: 0, anyUsd: false, tokens: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }, count: 0, model: "", ts: 0 }; fpMap.set(fp, g); }
        // guard PER-INVOCATION (entries are rolling sums; a legit 100-invocation card can exceed $50)
        const n = Math.max(1, Number(e.count) || 1);
        const cr = (e.tokens && typeof e.tokens === "object") ? Number(e.tokens.cacheRead) || 0 : 0;
        const implausible = (cr / n) > 50e6 || (typeof e.costUsd === "number" && (e.costUsd / n) > 50);
        g.count += n;
        const ets = Number(e.ts) || 0; if (ets > g.ts) g.ts = ets;
        if (!g.model && e.model) g.model = String(e.model).slice(0, 60);
        if (!implausible) {
          if (typeof e.costUsd === "number") { g.costUsd += e.costUsd; g.anyUsd = true; }
          if (e.tokens && typeof e.tokens === "object") { g.tokens.input += Number(e.tokens.input) || 0; g.tokens.output += Number(e.tokens.output) || 0; g.tokens.cacheWrite += Number(e.tokens.cacheWrite) || 0; g.tokens.cacheRead += Number(e.tokens.cacheRead) || 0; }
        }
      }
      let removedTotal = 0, addedTotal = 0; const results = [];
      for (const [proj, fpMap] of byProj) {
        // only reseed a lane that already exists on the board — never mint a lane for a stray cwd
        const known = state.tasks.some(t => t.project === proj) || !!state.projectMeta?.[proj] || Object.values(state.peers || {}).some(p => p.project === proj);
        if (!known) { results.push({ project: proj, skipped: "unknown-project" }); continue; }
        const removedIds = new Set(state.tasks.filter(t => t.source === "cc-subagent" && t.project === proj).map(t => t.id));
        state.tasks = state.tasks.filter(t => !removedIds.has(t.id));
        if (Array.isArray(state.events)) state.events = state.events.filter(e => !removedIds.has(e.taskId));
        let added = 0, usd = 0;
        for (const [fp, g] of fpMap) {
          const ts0 = (Number.isFinite(g.ts) && g.ts > 0 && g.ts <= now() + 864e5) ? Math.floor(g.ts) : now();
          const t = { id: ++state.taskSeq, project: proj, title: g.title, assignee: `subagent:${proj}`, status: "done",
            phase: "sub-agents", source: "cc-subagent", costKind: "subagent-notional",
            costUsd: g.anyUsd ? +g.costUsd.toFixed(6) : null, costNote: "recomputed from on-disk transcript",
            model: g.model || "", effort: "", tokens: g.anyUsd ? g.tokens : null, difficulty: "", deps: [],
            by: `recost:${proj}`, ts: ts0, updated: ts0, count: g.count, _fp: fp,
            history: [{ to: "done", by: "recost", ts: ts0 }] };
          state.tasks.push(t); added++; usd += g.anyUsd ? g.costUsd : 0;
        }
        removedTotal += removedIds.size; addedTotal += added;
        results.push({ project: proj, removed: removedIds.size, added, usd: +usd.toFixed(2) });
      }
      markDirty();
      return json(res, 200, { ok: true, removed: removedTotal, added: addedTotal, projects: results });
    }
    return false;
}
    // --- Kanban tasks ---
