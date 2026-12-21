// #14678: the one client core every surface shares (CLI, MCP, sessionstart, connect). It asks the hub
// for decisions and admissions and never ranks anything itself, so the same pinned inputs give the
// same plan whichever harness orchestrates. Transport is injected: get/post resolve to
// { ok, status, json, reason } and never throw (hooks/lib/api.mjs signedGet/signedPost).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { dep } from "../dep.mjs";
import { attachProbes, registryHash } from "../canary/registry.mjs";
import { readEpisodes, readLastRun, regressionBrief } from "../canary/canary.mjs";
import { CREW_ORDER_RULE, standingRules } from "../standing-rules.mjs";

export { standingRules };

export const CACHE_VERSION = 1;
const UNAVAILABLE_TEXT = "this hub keeps advice only: autonomous dispatch needs the PostgreSQL store and enforced signatures";

export const cachePaths = (busDir, project) => ({
  advice: join(busDir, "dispatcher", "advice", `${encodeURIComponent(project)}.json`),
  capacity: join(busDir, "dispatcher", "capacity", `${encodeURIComponent(project)}.json`),
});

// Lazy: the Claude plugin snapshot ships no node_modules, and schemas.mjs imports zod. Loading it here
// keeps mcp.mjs and the hooks booting; dep() borrows zod from the global trantor install.
let kitPromise = null;
const loadLocal = async (rel, spec) => {
  try { return await import(rel); } catch (error) { if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error; return dep(spec); }
};
export function dispatcherKit() {
  kitPromise ||= Promise.all([loadLocal("./schemas.mjs", "trantor/lib/dispatcher/schemas.mjs"), loadLocal("./snapshot.mjs", "trantor/lib/dispatcher/snapshot.mjs")])
    .then(([schemas, snapshot]) => ({ ...schemas, canonicalHash: snapshot.canonicalHash }));
  return kitPromise;
}
// Sorted by (project, card): the planner hashes the card list as given, so input order must not reach it.
const byCard = (a, b) => (a.project < b.project ? -1 : a.project > b.project ? 1 : a.card - b.card);
export async function parseCards(cards = []) {
  const { WorkCardSchema } = await dispatcherKit();
  return cards.map((c) => WorkCardSchema.parse(c)).sort(byCard);
}

const readJson = (path) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };
function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value) + "\n");
  renameSync(tmp, path);
}

const hubDown = (r) => r.status === 0;
// A hub without the dispatcher routes (404) or one that cannot serve them (5xx) is unavailable, not a refusal.
const unavailable = (r) => hubDown(r) || r.status === 404 || r.status >= 500;
const errorCode = (r) => r.json?.code || (hubDown(r) ? "hub_unreachable" : r.status === 404 ? "dispatch_unavailable" : `http_${r.status}`);
const reasonOf = (r) => hubDown(r) ? (r.reason || "unreachable") : r.json?.code || r.json?.error || `HTTP ${r.status}`;

export async function buildAdviceRequest({ project, cards = [], drafts = [], snapshotId, policyVersion }) {
  const request = { schemaVersion: 1, project, cards: await parseCards(cards) };
  if (drafts.length) request.drafts = await parseCards(drafts);
  if (snapshotId) request.snapshotId = snapshotId;
  if (policyVersion) request.policyVersion = policyVersion;
  return request;
}

/** The old relay_advise shape ({task, packages}) as draft cards, never dispatchable. Their client-local
 *  ids start at DRAFT_ID_BASE so they cannot collide with a stored card in the snapshot's ready queue. */
export const DRAFT_ID_BASE = 2 ** 40;
export function packagesToDrafts(packages = [], project) {
  return packages.map((p, i) => ({
    project, card: DRAFT_ID_BASE + i, revision: 0, kind: p.kind || "code",
    difficulty: ["easy", "medium", "hard"].includes(p.difficulty) ? p.difficulty : "medium",
    subsystem: "draft", size: "s", deps: [], resources: [], needs: [], features: [],
    effectClass: "workspace", artifactKind: "commit", drillSpecId: "draft", featureRegistryHash: "draft",
    drill: String(p.title || `package ${i + 1}`), readySinceMs: null, pin: null,
  }));
}

export function readCachedAdvice(busDir, project, now = Date.now()) {
  const row = readJson(cachePaths(busDir, project).advice);
  if (row?.v !== CACHE_VERSION || !row.decision) return null;
  return { ...row, ageMs: Math.max(0, now - row.cachedAtMs) };
}

// An unreachable hub hands back the last decision for the project, labelled, or nothing.
function fallbackAdvice({ r, busDir, project, now }) {
  const cached = busDir ? readCachedAdvice(busDir, project, now()) : null;
  const why = { status: r.status, code: errorCode(r), reason: reasonOf(r) };
  if (!cached) return { source: "none", dispatchable: false, decision: null, unavailable: why };
  return { source: "cached", dispatchable: false, cachedAtMs: cached.cachedAtMs, ageMs: cached.ageMs,
    decisionHash: cached.decisionHash, decision: cached.decision, unavailable: why };
}

const refusal = (status, code, cards = []) => ({ source: "refused", status, code, reasons: [], cards, dispatchable: false, decision: null });
const isCardNumber = (c) => Number.isSafeInteger(c) && c > 0;
const isObject = (c) => c !== null && Object(c) === c && !Array.isArray(c);

/** #14742: card numbers become the hub's own WorkCards. The planner refuses any card that differs from
 *  its snapshot's ready queue (card_stale), so the client copies each one from the projected snapshot
 *  (GET /capacity?version=1) and pins /advise to that snapshot. Objects in `cards` pass through. */
export async function resolveCards({ get, project, cards = [], snapshotId = null }) {
  const bad = cards.filter((c) => !isObject(c) && !isCardNumber(c));
  if (bad.length) return { ok: false, result: refusal(422, "card_number_invalid", bad) };
  if (!cards.some(isCardNumber)) return { ok: true, cards, snapshotId };
  const r = await get(`/capacity?version=1&project=${encodeURIComponent(project)}${snapshotId ? `&snapshotId=${encodeURIComponent(snapshotId)}` : ""}`);
  if (!r.ok) return { ok: false, unavailable: unavailable(r), r, result: unavailable(r) ? null : refusal(r.status, errorCode(r)) };
  const queue = r.json?.schemaVersion === 1 ? r.json.snapshot?.readyQueue : null;
  if (!Array.isArray(queue) || !r.json.snapshotId) return { ok: false, result: refusal(502, "card_lookup_unavailable") };
  const found = new Map(queue.filter((c) => c.project === project).map((c) => [c.card, c]));
  const missing = cards.filter((c) => isCardNumber(c) && !found.has(c));
  if (missing.length) return { ok: false, result: refusal(409, "card_not_ready", missing) };
  return { ok: true, cards: cards.map((c) => (isCardNumber(c) ? found.get(c) : c)), snapshotId: r.json.snapshotId };
}

/** The one advise path for CLI and MCP: resolve card numbers, build the request, ask the hub. */
export async function adviseCards({ get, post, busDir, project, cards = [], drafts = [], snapshotId, policyVersion, now = () => Date.now() }) {
  const resolved = await resolveCards({ get, project, cards, snapshotId });
  if (!resolved.ok) return resolved.unavailable ? fallbackAdvice({ r: resolved.r, busDir, project, now }) : resolved.result;
  const request = await buildAdviceRequest({ project, cards: resolved.cards, drafts, snapshotId: resolved.snapshotId, policyVersion });
  return requestAdvice({ post, busDir, request, now });
}

/** POST /advise. A hub decision is validated and cached; an unreachable hub yields the cached decision, labelled. */
export async function requestAdvice({ post, busDir, request, now = () => Date.now() }) {
  const r = await post("/advise", request);
  if (r.ok) {
    const { DecisionSchema, canonicalHash } = await dispatcherKit();
    const parsed = DecisionSchema.safeParse(r.json?.decision);
    if (!parsed.success) return { source: "refused", status: 502, code: "schema_invalid", dispatchable: false, decision: null };
    const decision = parsed.data;
    const dispatchable = r.json.dispatchable !== false;
    const decisionHash = canonicalHash(decision);
    if (dispatchable && busDir) writeJson(cachePaths(busDir, request.project).advice, { v: CACHE_VERSION, project: request.project, cachedAtMs: now(), decisionHash, decision });
    return { source: "hub", dispatchable, decisionHash, decision };
  }
  if (!unavailable(r)) return { source: "refused", status: r.status, code: errorCode(r), reasons: r.json?.reasons || [], dispatchable: false, decision: null };
  return fallbackAdvice({ r, busDir, project: request.project, now });
}

/** Deterministic, so a retry after a transport timeout reuses the key instead of rotating it. */
export const idempotencyKey = ({ project, decisionId, card, cardRevision }) => `${project}:${decisionId}:${card}:r${cardRevision}`;

export function dispatchRequests(decision, { project, only = null } = {}) {
  return decision.assignments
    .filter((a) => a.candidate && a.project === project && (only == null || only.includes(a.card)))
    .map((a) => ({ schemaVersion: 1, project, decisionId: decision.id, card: a.card, cardRevision: a.cardRevision,
      idempotencyKey: idempotencyKey({ project, decisionId: decision.id, card: a.card, cardRevision: a.cardRevision }),
      expectedPolicyVersion: decision.policyVersion }));
}

/** POST /dispatch for one card. Nothing outside the hub's 202/200 counts as admitted. */
export async function requestDispatch({ post, request }) {
  const r = await post("/dispatch", request);
  const card = request.card;
  if (r.ok) return { card, admitted: true, status: r.status, receipt: r.json };
  const code = errorCode(r);
  const result = { card, admitted: false, status: r.status, code, reasons: r.json?.reasons || [], retryable: r.json?.retryable ?? unavailable(r) };
  if (code === "dispatch_unavailable") result.message = UNAVAILABLE_TEXT;
  else if (hubDown(r)) result.message = `hub unreachable (${reasonOf(r)}): nothing was launched`;
  return result;
}

/** One request per assigned card, in decision order; partial admission is normal and reported per card. */
export async function dispatchDecision({ post, decision, project, only = null }) {
  const results = [];
  for (const request of dispatchRequests(decision, { project, only })) {
    const result = await requestDispatch({ post, request });
    results.push(result);
    if (result.code === "dispatch_unavailable" || result.code === "hub_unreachable" || result.code === "kill_switch") break;
  }
  return { decisionId: decision.id, admitted: results.filter((r) => r.admitted).length, results };
}

/** GET /capacity?version=1. An unreachable hub returns the last envelope, localOnly, with its age and no token. */
export async function readCapacity({ get, busDir, project, snapshotId = null, now = () => Date.now() }) {
  const q = `/capacity?version=1&project=${encodeURIComponent(project)}${snapshotId ? `&snapshotId=${encodeURIComponent(snapshotId)}` : ""}`;
  const r = await get(q);
  const path = busDir ? cachePaths(busDir, project).capacity : null;
  if (r.ok && r.json) {
    // An older hub ignores ?version=1 and answers with the display ledger: shown, never cached as a plan view.
    const versioned = r.json.schemaVersion === 1;
    if (versioned && path) writeJson(path, { v: CACHE_VERSION, cachedAtMs: now(), envelope: r.json });
    return { ...r.json, localOnly: false, versioned };
  }
  if (!unavailable(r)) return { refused: true, status: r.status, code: errorCode(r), localOnly: true };
  // #14678: a reachable hub with no planning view (JSON store, auth off: 503/404 dispatch_unavailable) is unversioned, not offline.
  if (!hubDown(r) && errorCode(r) === "dispatch_unavailable") return { versioned: false, localOnly: false, status: r.status, code: "dispatch_unavailable" };
  const cached = path ? readJson(path) : null;
  const base = { localOnly: true, reason: reasonOf(r), dispatchToken: null };
  if (cached?.v !== CACHE_VERSION) return { ...base, sourceAgeMs: null, envelope: null };
  return { ...base, sourceAgeMs: Math.max(0, now() - cached.cachedAtMs), envelope: cached.envelope };
}

const claimPaths = (card) => card.resources
  .filter((r) => r.kind === "file" || r.kind === "tree")
  .map((r) => (r.kind === "tree" && !r.key.endsWith("/") ? `${r.key}/` : r.key));

/** Feature wiring at preflight: probes attach by claimed path, unioned with card.features (TDD 7.1). */
export function wireFeatures({ cards, rows, rationales = {} }) {
  const current = registryHash(rows);
  return cards.map((card) => {
    const attached = attachProbes({ rows, claims: claimPaths(card), declaredFeatures: card.features, noFeatureImpact: rationales[card.card] || null });
    const byPath = attached.features.filter((f) => !card.features.includes(f));
    const problems = [...attached.problems];
    if (card.featureRegistryHash !== current) problems.push(`card #${card.card} was planned against registry ${String(card.featureRegistryHash).slice(0, 12)}, now ${current.slice(0, 12)}: replan and reverify`);
    return { card: card.card, ok: problems.length === 0, features: attached.features, attachedByPath: byPath,
      probeIds: attached.probeIds, hosts: attached.hosts, unmapped: attached.unmapped, registryHash: current, problems };
  });
}

const fmtAge = (ms) => ms == null ? "unknown age" : ms < 60e3 ? `${Math.round(ms / 1e3)}s` : ms < 3600e3 ? `${Math.round(ms / 60e3)}m` : ms < 86400e3 ? `${Math.round(ms / 3600e3)}h` : `${Math.round(ms / 86400e3)}d`;

export function renderAdvice(result) {
  if (result.source === "refused") {
    const reasons = (result.reasons || []).map((r) => r.code).join(", ");
    const cards = result.cards?.length ? ` for ${result.cards.map((c) => `#${c}`).join(", ")}` : "";
    return `ADVICE REFUSED: ${result.code} (HTTP ${result.status})${cards}${reasons ? `: ${reasons}` : ""}`;
  }
  if (result.source === "none") return `NO ADVICE: hub unavailable (${result.unavailable.reason}) and no cached decision for this project. Nothing launches.`;
  const d = result.decision;
  const lines = result.source === "cached"
    ? [`CACHED ADVICE, ${fmtAge(result.ageMs)} old: hub unavailable (${result.unavailable.reason}). Advice only, nothing launches from it.`]
    : [`ADVICE from hub: decision ${d.id} · snapshot ${d.snapshotId} · policy ${d.policyVersion} · ${d.mode}${result.dispatchable ? "" : " · drafts, not dispatchable"}`];
  for (const a of d.assignments) {
    const c = a.candidate;
    lines.push(c ? `  #${a.card} r${a.cardRevision} → ${c.provider}/${c.model ?? "unknown model"} (${c.effort}) via ${c.harness} on ${c.machine}${c.seatId ? ` [${c.seatId}]` : ""}: ${a.reason}`
      : `  #${a.card} r${a.cardRevision} → no candidate: ${a.reason}`);
  }
  for (const w of d.waiting) lines.push(`  #${w.card} waits: ${w.reasons.join(", ")}`);
  for (const e of d.explanation) lines.push(`  · ${e}`);
  return lines.join("\n");
}

export function renderDispatch(outcome) {
  const lines = [`DISPATCH decision ${outcome.decisionId}: ${outcome.admitted}/${outcome.results.length} admitted`];
  for (const r of outcome.results) {
    if (r.admitted) lines.push(`  #${r.card} admitted: attempt ${r.receipt.attemptId} · lease ${r.receipt.leaseId} · ${r.receipt.state}${r.receipt.replayed ? " (replayed)" : ""}`);
    else lines.push(`  #${r.card} not admitted: ${r.code}${r.message ? `, ${r.message}` : ""}${r.reasons.length ? ` (${r.reasons.map((x) => x.code).join(", ")})` : ""}`);
  }
  return lines.join("\n");
}

function capacityLines(capacity) {
  if (capacity.refused) return [`CAPACITY refused: ${capacity.code}`];
  if (capacity.localOnly) return [`CAPACITY local-only (${capacity.reason}): ${capacity.envelope ? `last hub view ${fmtAge(capacity.sourceAgeMs)} old` : "no hub view cached"}; no dispatch token`];
  const degraded = capacity.degraded?.length ? ` · degraded: ${capacity.degraded.join(", ")}` : "";
  if (!capacity.versioned) return ["CAPACITY hub has no planning view yet (display ledger only)"];
  return [`CAPACITY snapshot ${capacity.snapshotId} · policy ${capacity.policyVersion ?? "unknown"}${degraded}`];
}

/** Before every batch: open regressions first, then capacity, then feature wiring per card. */
export async function preflight({ get, busDir, project, cards = [], rows = [], rationales = {}, snapshotId = null, now = () => Date.now() }) {
  const regressions = regressionBrief({ episodes: readEpisodes(busDir), lastRun: readLastRun(busDir), now: now() });
  const capacity = await readCapacity({ get, busDir, project, snapshotId, now });
  const features = wireFeatures({ cards, rows, rationales });
  const lines = [...regressions, ...capacityLines(capacity)];
  for (const f of features) {
    lines.push(`FEATURES #${f.card}: ${f.features.join(", ") || "none"}${f.attachedByPath.length ? ` (attached by path: ${f.attachedByPath.join(", ")})` : ""}${f.probeIds.length ? ` · probes ${f.probeIds.join(", ")}` : ""}`);
    for (const p of f.problems) lines.push(`  ✗ ${p}`);
  }
  return { ok: features.every((f) => f.ok), regressions, capacity, features, lines };
}

export const BRIEF_MARKER = "trantor:orchestrator-brief";

/** The dispatch rule, one source for every harness: hooks render it for Claude Code, connect writes it for Codex. */
export function orchestratorBrief() {
  // crew first, the hub plan when it answers: the plan-only brief left orchestrators with no way to build (#15352)
  return [
    "You orchestrate a Trantor project: crew seats build, you plan, contract, review and verify. The same commands work in Claude Code, Codex, Kimi and opencode.",
    "1. See what you have: `trantor capacity` lists the machines (this one and remote ones such as the server), the seats on each, and every provider's quota. `trantor seat-why <agent>` explains a seat that is down. Before a batch, `trantor dispatch preflight --json` prints open regressions first; deal with those before new work.",
    "2. Start seats: `trantor up <agent>` here, or `trantor up --machine <id> <agent>` on another machine (that machine needs a checkout of the project in its projects folder; if it has none, clone it there over ssh first). Pick a provider with quota left.",
    "3. Contract each seat over the bus (relay_send): card number, files, gate, drill. One card per contract; a seat ends its turn with a commit. Gate every result yourself from the commit before moving the card to done.",
    "4. Plan through the hub when it answers: `trantor advise --card <n> --json`; when it returns dispatchable true, admit with `trantor dispatch --decision <id> --json` (a timed-out dispatch is retried with the same command). CACHED or unavailable advice launches nothing: do not wait on it and do not build it yourself; start seats with step 2 and retry advice later.",
    `5. ${CREW_ORDER_RULE}`,
    'On Capture tickets, answer crew questions directly with relay_send and re set to the ask id. Only you can use relay_ask with to: "recorder" when the person who recorded the ticket must clarify it. Relay their answer back to the seat.',
    'Who gets asked: a ticket question goes to the recorder. Otherwise ask ONE roster person with relay_ask to "person:<id>", chosen first by the "about" line, then by role (product, domain-expert, design, testing, engineering, operations). Priorities, money, anything irreversible, no fit, or a tie go to the owner; never ask everyone with a role.',
    'As soon as a question or decision needs the operator or project owner, file it with relay_ask on the relevant card. Set to="person:<id>" using the owner’s roster ID or the named manager’s ID. You may also ask in the session, but never leave it there alone. The ask waits in the operator’s Inbox: say "in your Inbox" and name the ask id (ask #123), never "in Trantor", where they cannot find it.',
    "6. Answer a Capture bump this turn. Read the card and check what is happening. Use relay_send to the sender with re set to the bump message id. Explain the real state and what it waits on in plain words for someone who cannot see the board.",
    '7. Mark a done card live only after you check the deployed product against its drill. Call relay_task_move with the card id, status "done" and live {where, sha}. Give the deployment URL or location and the deployed commit SHA. Leave live unset until you verify both.',
  ].join("\n");
}

/** Insert or replace the marked brief block in an instruction file's text; idempotent. */
export function upsertBriefBlock(text, brief = orchestratorBrief()) {
  const start = `<!-- ${BRIEF_MARKER}:start -->`, end = `<!-- ${BRIEF_MARKER}:end -->`;
  const block = `${start}\n${brief}\n${end}`;
  const from = text.indexOf(start), to = text.indexOf(end);
  if (from !== -1 && to > from) return text.slice(0, from) + block + text.slice(to + end.length);
  return `${text}${text && !text.endsWith("\n") ? "\n" : ""}${text ? "\n" : ""}${block}\n`;
}

/** What a session boot renders: open regressions and stale-canary incidents first, then the dispatch rule. */
export function sessionBrief({ busDir, now = Date.now() }) {
  const regressions = regressionBrief({ episodes: readEpisodes(busDir), lastRun: readLastRun(busDir), now });
  return [...regressions, orchestratorBrief()].join("\n");
}
