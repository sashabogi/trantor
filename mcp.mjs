#!/usr/bin/env node
import { createLiveClient, liveArguments, liveRequest } from './lib/live-client.mjs';
// trantor MCP server — gives ANY MCP-capable agent (Claude Code, Codex, Gemini, …)
// tools to talk to OTHER live agent sessions through the relay hub. Loaded per-session
// via the agent's MCP config. Identity + hub URL come from env (RELAY_SESSION, RELAY_URL).
// Loading this server AUTO-REGISTERS the session — so presence works on every agent.
import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";
import { homedir, hostname } from "node:os";
import { execSync, spawnSync } from "node:child_process";
import { leaseClient, releaseLeaseOnEnd, localMachine, orchestrationPolicies, ORCHESTRATOR_RENEW_MS, primaryHost } from "./lib/orchestration.mjs";
import { recordSessionInstance } from "./lib/session-instances.mjs";
import { randomUUID } from "node:crypto";
import { advise, loadWorld } from "./bin/advise.mjs";
import { missingLocalRunners } from "./bin/crew/processes.mjs";
import { adviseCards, buildAdviceRequest, dispatchDecision, packagesToDrafts, parseCards, preflight, readCachedAdvice, readCapacity, requestAdvice } from "./lib/dispatcher/preflight.mjs";
import { loadRegistry } from "./lib/canary/registry.mjs";
import { loadSeatRecord } from "./lib/seat-record.mjs";
import { resolveProject, hostId, resolveHubInfo, nonSeatReason, orchWriterSid, readOrchSessionRecord, busDir } from "./lib/project.mjs";
import { processYieldsLease } from "./lib/helper-host.mjs";
import { writeHandoff } from "./hooks/lib/handoff.mjs";
import { signedPost, signedGet } from "./hooks/lib/api.mjs";
import { ledgerPaths, inboxStart, anchorCursor, readCursor, writeCursor, recordRendered } from "./hooks/lib/inbox-ledger.mjs";
import { formatInboxPage, fmtMessage } from "./hooks/lib/inbox-page.mjs";
import { assertNoSecrets } from "./lib/scrub.mjs";
import { isAddressablePeer, registeredOrchestrator } from "./lib/orchestrator-target.mjs";
import { cardRefs, senderProjectOf, owesReadContract, isMessageCardTitle, OPEN_CARD_STATUSES, ownCardForInstance, contractedCardIds, hasContractText } from "./lib/turn-policy.mjs";
import { markDoing, hollowVerdict, blastRadius, blastLine } from "./hooks/lib/hollow-move.mjs";
import { deploymentVerdict, verifiedSha, appendDeployment } from "./lib/deploy-verification.mjs";
import { createBrowserClient, BrowserError } from "./lib/browser-client.mjs";
import { appClick, appControlTool, appNavigate, appRead, appScreenshotTool, appWindow } from "./lib/app-screenshot.mjs";
import { readFile } from "node:fs/promises";
import { registerHistoryTool } from "./lib/history/tool.mjs";

import { dep } from "./lib/dep.mjs";
import { createSender, unsavedNote } from "./lib/send-once.mjs";
import { wakeSizeNotice } from './bin/crew-payload.mjs';

const { McpServer } = await dep("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = await dep("@modelcontextprotocol/sdk/server/stdio.js");
const { z } = await dep("zod");

// Stable project key: RELAY_PROJECT > git-repo-root basename > cwd basename. Keying by
// the git root (not a loose cwd basename) stops one repo fragmenting into several lanes.
const PROJECT = resolveProject(process.env.CLAUDE_PROJECT_DIR || process.cwd());
// Hub URL is PER-PROJECT (TDD §12.1): RELAY_URL env → config.json hubs[PROJECT] → legacy global
// `url` → local default. The boot snapshot carries HOW it was chosen (#7893): a fallback hub must
// say so at startup and in every tool error, never surface as silent localhost. api() re-resolves.
const HUB_INFO = resolveHubInfo(PROJECT);
const URL_BASE = HUB_INFO.url;
// Identity: the runner's exact RELAY_SESSION wins, then its RELAY_AGENT. A multi-seat host such as
// OpenCode contributes only RELAY_AGENT_FALLBACK in its global MCP config, so qwen/glm/deepseek do
// not get rebranded "opencode" when that config is overlaid on the runner environment.
const SESSION_AGENT = process.env.RELAY_AGENT || process.env.RELAY_AGENT_FALLBACK;
const SESSION = process.env.RELAY_SESSION
  || (SESSION_AGENT ? `${SESSION_AGENT}:${PROJECT}` : `${hostId()}:${PROJECT}`);
const sessionLedger = ledgerPaths(SESSION, "");
const liveClient = createLiveClient({ project: PROJECT, session: SESSION, machine: hostId(),
  request: (method, path, body, options) => liveRequest(method, path, body, { ...options, project: PROJECT, session: SESSION, instance: INSTANCE_ID }) });
const INBOX_TIMEOUT_MS = Number(process.env.RELAY_INBOX_TIMEOUT_MS) || 15000;
const INBOX_SEED_TIMEOUT_MS = Number(process.env.RELAY_INBOX_FIRST_TIMEOUT_MS || process.env.RELAY_INBOX_TIMEOUT_MS || 0);
let cursor = 0;
// First-call guard: a new MCP process must NOT replay the historical backlog the instant
// relay_inbox/relay_wait is called (one project got 2,379 msgs / 520KB back). The seed anchors to
// runner start (MCP boot without a runner), never to the first call — a "now" seed swallowed #7282. PEEK only: the hooks own the
// delivery ledger; a non-peek seed here marked unseen messages delivered.
const BOOT_TS = inboxStart();
// #13923: when the SEAT INSTANCE (the runner) started, stamped into the turn shell's env. A seat
// name is reused across instances, so "cards assigned to my name" must not cross this line: an
// assignment made before it belongs to a predecessor that happened to wear the same name. 0 = no
// runner over us (a solo session, or an old runner) — the fence fails open.
const SEAT_BOOT_TS = Number(process.env.TRANTOR_SEAT_BOOT_TS) || 0;
let cursorSeeded = false;
// Only peeks can safely retry. A consuming read may have advanced deliveredUpTo before timing out.
// Keep explicit operator deadlines hard and give default peeks one longer attempt on a slow hub.
async function peekInbox(since, deadline) {
  const path = `/inbox?session=${encodeURIComponent(SESSION)}&since=${since}&peek=1`;
  try {
    return await api("GET", path, undefined, { timeoutMs: deadline || 4000 });
  } catch (error) {
    if (deadline || !error.timedOut) throw error;
    return api("GET", path, undefined, { timeoutMs: INBOX_TIMEOUT_MS });
  }
}
async function seedCursor() {
  if (cursorSeeded) return;
  const r = await peekInbox(readCursor(sessionLedger), INBOX_SEED_TIMEOUT_MS);
  const anchored = anchorCursor(r?.messages, BOOT_TS);
  const delivered = Number(r?.deliveredUpTo) || 0;
  const saved = readCursor(sessionLedger);
  cursor = Math.max(cursor, anchored, delivered, saved);
  cursorSeeded = true;
  if (cursor > 0) writeCursor(sessionLedger, cursor);
}
function syncCursorFromLedger() {
  const saved = readCursor(sessionLedger);
  if (saved > cursor) cursor = saved;
}
function adoptInboxCursor(res, messages = []) {
  const resCursor = Number(res?.cursor);
  const hubDelivered = Number(res?.deliveredUpTo) || 0;
  const maxMsgId = (messages || []).reduce((hi, m) => Math.max(hi, Number(m?.id) || 0), 0);
  if (res?.rewound && Number.isSafeInteger(resCursor) && resCursor >= 0) {
    cursor = resCursor;
    writeCursor(sessionLedger, cursor, { force: true });
    return;
  }
  const next = Math.max(
    cursor,
    Number.isSafeInteger(resCursor) && resCursor >= 0 ? resCursor : 0,
    Number.isSafeInteger(hubDelivered) && hubDelivered >= 0 ? hubDelivered : 0,
    maxMsgId,
  );
  if (next > cursor) {
    cursor = next;
    writeCursor(sessionLedger, cursor);
  }
}

// Every hub call is SIGNED with this session's Ed25519 keypair (TDD §7.3) via hooks/lib/api.mjs:
// writes bind /send's `from` to the signer (closing the self-asserted `from` RCE hole), reads stay
// alive under an enforcing hub and are scope-filtered by the hub to this identity's grants. The
// client fail-opens on a down hub ({ok:false}); we throw so individual tools .catch it.

// Instance id: no harness session_id exists here, so mint a
// random id at boot — its lifetime ≈ the session's; the endorsed subkey it keys signs all traffic.
const INSTANCE_ID = `mcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
try {
  const removeInstance = recordSessionInstance(SESSION, INSTANCE_ID);
  process.once("exit", removeInstance);
} catch (error) {
  process.stderr.write(`[trantor-mcp] cannot record session instance: ${error.message}\n`);
}
let leadership;
async function fenced(path, body) {
  if (!leadership) return body;
  await leadership.recover(path, processYieldsLease);
  return leadership.decorate(path, body);
}
async function api(method, path, payload, { timeoutMs } = {}) {
  // PROJECT explicitly, never the client's cwd fallback: this server's project is fixed at boot,
  // and letting the hub be re-derived per call is how a session ends up writing to two hubs.
  // #7755: every write carries an op id; signedPost resolves its own timeout through GET /_op,
  // so a timed-out write comes back committed, rejected, or ambiguous in those words.
  const r = method.toUpperCase() === "GET"
    ? await signedGet(path, { session: SESSION, instance: INSTANCE_ID, project: PROJECT, timeoutMs })
    : await signedPost(path, { ...await fenced(path, payload), _op: randomUUID() }, { session: SESSION, instance: INSTANCE_ID, project: PROJECT, timeoutMs });
  if (!r.ok) {
    // A timeout is not an outage: `hub 0 on /tasks` once read as a DEAD HUB while the hub was 200 OK
    // and merely slow, and a reader who cannot tell them apart retries past a real outage. #7893:
    // the message also names the hub and the rule that chose it, so a seat on the wrong hub is
    // diagnosed from the first failed tool call instead of after its messages go missing.
    const what = r.status === 0 ? (r.reason || "unreachable") : `hub ${r.status}`;
    const { url: hubUrl, via } = resolveHubInfo(PROJECT);
    const error = new Error(`${what} on ${path} — hub ${hubUrl} (via ${via})${r.json?.error ? `: ${r.json.error}` : ""}`);
    error.status = r.status;
    error.timedOut = r.timedOut;
    error.hubError = r.json?.error || "";
    error.body = r.json;
    throw error;
  }
  return r.json;
}
const sendMessage = createSender({ post: payload => api("POST", "/send", payload), knowsIds: async () => (await api("GET", "/health")).sendIds === true });
const fmt = fmtMessage;

const server = new McpServer({ name: "trantor", version: "0.1.0" });
registerHistoryTool(server, z, { project: PROJECT, session: SESSION });

const browser = createBrowserClient({ session: SESSION, project: PROJECT,
  label: process.env.TRANTOR_ORCH === PROJECT ? "orchestrator" : SESSION.split(":")[0] });
const browserPage = { page: z.string().optional().describe("Page id; omit for the active page") };
async function browserCall(op, args, extra) {
  try {
    let progress = 0;
    const result = await browser(op, args, async message => {
      const progressToken = extra?._meta?.progressToken;
      if (progressToken !== undefined) await extra.sendNotification({ method: "notifications/progress",
        params: { progressToken, progress: ++progress, message } });
    });
    const content = [{ type: "text", text: JSON.stringify(result) }];
    if (op === "screenshot") {
      const png = await readFile(result.path);
      content.push({ type: "image", mimeType: "image/png", data: png.toString("base64") });
    }
    return { content };
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: error.message }],
      structuredContent: { error: error.code || "browser_error", message: error.message } };
  }
}
function browserTarget(args, coordinates = false) {
  const count = Number(args.ref !== undefined) + Number(args.selector !== undefined)
    + Number(coordinates && (args.x !== undefined || args.y !== undefined));
  if (count !== 1 || (coordinates && ((args.x === undefined) !== (args.y === undefined)))) {
    throw new BrowserError("bad_request", coordinates
      ? "Choose exactly one target: ref, selector, or both x and y"
      : "Choose exactly one target: ref or selector");
  }
}
function invalidBrowserArgs(error) {
  return { isError: true, content: [{ type: "text", text: error.message }],
    structuredContent: { error: error.code, message: error.message } };
}

server.tool("browser_open", "Open a URL in the project's browser. Waits for operator approval or control when needed.",
  { ...browserPage, url: z.string().min(1), new_page: z.boolean().optional() },
  ({ new_page, ...args }, extra) => browserCall(new_page ? "new_page" : "open", args, extra));
server.tool("browser_read", "Read the page text and interactive element refs. Refs last until navigation.",
  { ...browserPage, max_chars: z.number().int().positive().optional() },
  (args, extra) => browserCall("read", args, extra));
server.tool("browser_click", "Click one element ref, CSS selector, or point (x, y).",
  { ...browserPage, ref: z.string().min(1).optional(), selector: z.string().min(1).optional(), x: z.number().optional(), y: z.number().optional() },
  (args, extra) => {
    try { browserTarget(args, true); } catch (error) { return invalidBrowserArgs(error); }
    return browserCall("click", args, extra);
  });
server.tool("browser_type", "Type text into an element ref or CSS selector, optionally submitting it.",
  { ...browserPage, ref: z.string().min(1).optional(), selector: z.string().min(1).optional(), text: z.string(), submit: z.boolean().optional() },
  (args, extra) => {
    try { browserTarget(args); } catch (error) { return invalidBrowserArgs(error); }
    return browserCall("type", args, extra);
  });
server.tool("browser_scroll", "Scroll the page vertically by dy pixels.",
  { ...browserPage, dy: z.number() }, (args, extra) => browserCall("scroll", args, extra));
server.tool("browser_screenshot", "Capture a PNG of the page or element ref; returns the image and its saved path.",
  { ...browserPage, ref: z.string().min(1).optional() },
  ({ ref, ...args }, extra) => browserCall("screenshot", { ...args, element: ref }, extra));
server.tool("app_screenshot", "Capture the desktop app's main window or a project's pop-out as a PNG. No Screen Recording permission needed.",
  { window: z.enum(["main", "popout"]).optional(), project: z.string().min(1).optional() },
  args => appScreenshotTool(args));
// #14584: agents drive the Trantor app's own UI over the app socket, no macOS permissions.
server.tool("app_window", "Resize (size: WxH in logical pixels, or restore the saved frame), fullscreen, unfullscreen or focus the Trantor app's own window (main, or a project's pop-out).",
  { action: z.enum(["fullscreen", "unfullscreen", "focus", "size"]), size: z.string().optional(), window: z.enum(["main", "popout"]).optional(), project: z.string().min(1).optional() },
  args => appControlTool(() => appWindow(args)));
server.tool("app_navigate", "Navigate the Trantor app to a screen (dashboard, inbox, code, board, settings, ...) and optionally switch the active project.",
  { screen: z.string().min(1).optional(), project: z.string().min(1).optional(), lens: z.string().min(1).optional() },
  args => appControlTool(() => appNavigate(args)));
server.tool("app_click", "Click the Trantor app's own UI by accessible name (aria-label, else trimmed text; an exact match, then a unique prefix over buttons, links, tabs, treeitems, menuitems and options) or a CSS selector. No match, or several equal matches, is an error naming the candidates.",
  { name: z.string().min(1).optional(), selector: z.string().min(1).optional(), window: z.enum(["main", "popout"]).optional(), project: z.string().min(1).optional() },
  args => appControlTool(() => appClick(args)));
server.tool("app_read", "Read the Trantor app's visible text and the screen it is showing, or one element's text by CSS selector.",
  { window: z.enum(["main", "popout"]).optional(), project: z.string().min(1).optional(), selector: z.string().min(1).optional(), max_chars: z.number().int().positive().optional() },
  args => appControlTool(() => appRead({ ...args, maxChars: args.max_chars })));
server.tool("browser_resize", "Emulate a device or set width and height in pixels. Omit both to reset.",
  { ...browserPage, device: z.enum(["iPhone 15", "iPhone SE", "Pixel 8", "iPad", "Laptop", "Desktop"]).optional(),
    w: z.number().positive().optional(), h: z.number().positive().optional() },
  (args, extra) => {
    if ((args.w === undefined) !== (args.h === undefined) || (args.device !== undefined && args.w !== undefined)) {
      return invalidBrowserArgs(new BrowserError("bad_request", "Choose device, both w and h, or no size to reset"));
    }
    return browserCall("resize", args, extra);
  });
server.tool("browser_pages", "List the project's browser pages.", browserPage,
  (args, extra) => browserCall("pages", args, extra));
server.tool("browser_back", "Go back in the browser page's history.", browserPage,
  (args, extra) => browserCall("back", args, extra));
server.tool("browser_forward", "Go forward in the browser page's history.", browserPage,
  (args, extra) => browserCall("forward", args, extra));

server.tool("relay_whoami", "Show this session's relay identity, project, hub URL, HOW that hub was chosen, and whether this session is actually a registered seat.", {}, async () => {
  // A diagnostic must observe, never mutate: this tool used to POST /register before answering, so
  // asking "where am I?" from a non-project directory CREATED the phantom seat it then reported,
  // and the answer looked healthy. It now reports the truth — an unregistered session, or a hub
  // that is a fallback rather than a pin.
  const { url, via } = resolveHubInfo(PROJECT);
  const viaText = { env: "RELAY_URL env override", pin: "pinned for this project", global: "GLOBAL DEFAULT — this project is not pinned", default: "BUILT-IN DEFAULT — no config found" }[via] || via;
  let text = `session=${SESSION}\nproject=${PROJECT}\nhub=${url}\nhub_via=${via} (${viaText})\nregistered=${isHomeDirSession ? "NO" : "yes"}`;
  if (isHomeDirSession) {
    text += `\n\n⚠️ This session is NOT a seat — its directory is ${nonProjectReason}, so it never registered.`
      + ` relay_peers will look empty and relay_send reaches nobody. That is NOT the bus being down.`
      + ` Fix it by running Claude from the project directory (cd <project> && claude).`;
  }
  if (via === "global" || via === "default") {
    text += `\n\n⚠️ "${PROJECT}" has no hub pin, so ${url} is a fallback, not a routing decision.`
      + ` If the crew is pinned elsewhere this seat cannot see them. Check \`trantor hub list\`;`
      + ` pin with \`trantor hub set ${PROJECT} <url>\`.`;
  }
  return { content: [{ type: "text", text }] };
});

server.tool("relay_contracts", "What you dispatched and are still owed: each direct message you sent, its age, whether the assignee is alive, and a disposition. WAITING (alive, working), STALLED (offline or overdue: poke, swap or reassign), ABANDONED (gone for good: reassign), SUPERSEDED (they answered a newer contract: no action), or answered with the outcome. Call before concluding a crew is idle, stuck or done; bus silence is not evidence.", {},
  async () => {
    let r;
    try { r = await api("GET", `/contracts?session=${encodeURIComponent(SESSION)}&project=${encodeURIComponent(PROJECT)}`); }
    catch (e) { return { content: [{ type: "text", text: `could not reach the hub: ${e?.message || e}` }] }; }
    // The hub keeps abandoned contracts in their own key so older stop hooks stop blocking on them.
    // The ledger still wants to SHOW them, so put the two halves back together here.
    const all = [...(r?.contracts || []), ...(r?.abandonedContracts || []), ...(r?.supersededContracts || []), ...(r?.ackContracts || [])]
      .sort((a, b) => a.ts - b.ts);
    if (!all.length) return { content: [{ type: "text", text: "You have not dispatched any contracts in the last 24h." }] };
    // Fall back to the pre-disposition shape when talking to an older hub.
    const disp = (c) => c.disposition || (c.answered ? "answered" : (c.assigneeOnline ? "waiting" : "stalled"));
    const open = all.filter(c => disp(c) === "waiting" || disp(c) === "stalled");
    const abandoned = all.filter(c => disp(c) === "abandoned");
    const superseded = all.filter(c => disp(c) === "superseded");
    const acks = all.filter(c => disp(c) === "ack");
    const mins = (ms) => (ms >= 60000 ? `${Math.round(ms / 60000)}m` : `${Math.round(ms / 1000)}s`);
    const MARK = { answered: "✅", waiting: "⏳", stalled: "⚠️", abandoned: "🪦", superseded: "⤳", ack: "·" };
    const line = (c) => {
      const d = disp(c);
      const health = d === "answered" ? "" :
        c.assigneeOnline ? ` · alive (${c.assigneeStatus || "no status"})`
        : c.assigneeLastSeenMs == null ? " · NEVER SEEN on the bus"
        : ` · LAST SEEN ${mins(c.assigneeLastSeenMs)} ago`;
      const out = d === "answered" ? ` → ${String(c.answer?.text || "").slice(0, 120)}` : "";
      const tag = d === "answered" ? "" : ` [${d.toUpperCase()}]`;
      return `${MARK[d] || "⏳"} #${c.id} → ${c.to} (${mins(c.ageMs)} ago)${tag}${health}: "${String(c.text).slice(0, 100)}"${out}`;
    };
    const notes = [];
    if (open.some(c => disp(c) === "stalled")) {
      notes.push("⚠️ A STALLED contract's assignee is offline or overdue. Waiting will not finish the work — check it, swap it (`trantor swap <agent>`), or reassign.");
    }
    if (abandoned.length) {
      notes.push(`🪦 ${abandoned.length} ABANDONED: the assignee has been gone too long for these to ever be answered. Nobody is coming back — reassign the work or drop it deliberately.`);
    }
    if (superseded.length) {
      notes.push(`⤳ ${superseded.length} SUPERSEDED: the assignee is alive and has since answered a newer contract from you, so these were never going to be answered. Nothing is owed — do not chase them.`);
    }
    if (acks.length) {
      notes.push(`· ${acks.length} ACK: sent with wake:false, or as a receipt/status. You declared nothing was owed on these, so they never wait and never stall.`);
    }
    const text = `${open.length} outstanding of ${all.length - acks.length} contract(s) in the last 24h`
      + (abandoned.length ? ` (plus ${abandoned.length} abandoned)` : "")
      + (superseded.length ? ` (plus ${superseded.length} superseded)` : "")
      + (acks.length ? ` (plus ${acks.length} acks, nothing owed)` : "") + `:\n`
      + all.slice(-25).map(line).join("\n")
      + (notes.length ? "\n\n" + notes.join("\n") : "");
    return { content: [{ type: "text", text }] };
  });

// #17851: the check a finished card must pass, run by the seat's own runner.
const CHECK_HELP = "the CHECK: one command line, such as 'node test/x.mjs'. Where checks are on for the project, the seat's machine "
  + "runs it on a clean copy of each finished commit, and a failure goes back to the seat, up to three times. "
  + "Orchestrator only; the hub refuses the seat";
// #17891: a finished piece of work the operator can only judge by using it.
const TRY_HELP = "READY TO TRY: what only the operator can judge by using it, in plain words for a person on their phone. what: what to do; "
  + "lookFor: what they should see; build: which build has it. Needs status testing. The answer comes back to you as a message. "
  + "Orchestrator only; the hub refuses a seat";
server.tool("relay_task_add", "Add a Kanban card (defaults: this project, assigned to you, status todo). `project` targets another board. Attach a `note` when the title alone lacks context; it lands on the card's log (last 40 kept).",
  { title: z.string(), status: z.enum(["todo","doing","testing","failed","done","blocked"]).optional(), assignee: z.string().optional(), difficulty: z.enum(["easy","medium","hard"]).optional(), model: z.string().optional(), deps: z.array(z.number()).optional(), phase: z.string().optional(), note: z.string().max(2000).optional(), project: z.string().optional(), checklist: z.array(z.string().max(200)).max(20).optional().describe("acceptance items; tick with relay_task_check only when truly met"), drill: z.string().max(300).optional().describe("the DRILL: what a person does on the built artifact and must see, not a test command. The hub refuses done without a drill line (this field, a checklist item or a note starting 'Drill:')"),
    gate: z.string().max(500).optional().describe(CHECK_HELP),
    tryIt: z.object({ what: z.string().max(140), lookFor: z.string().max(200), build: z.string().max(40).optional() }).optional().describe(TRY_HELP) },
  async ({ title, status, assignee, difficulty, model, deps, phase, note, project, checklist, drill, gate, tryIt }) => {
    const proj = project || PROJECT;
    const { task } = await api("POST", "/task", { project: proj, title, status: status || "todo", assignee: assignee || SESSION, difficulty, model, deps, phase, note, checklist, drill, gate, tryIt, by: SESSION });
    return { content: [{ type: "text", text: `card #${task.id} added to ${proj}: "${title}" [${task.status}]${phase?` · phase ${phase}`:""}${task.checklist?.length?` · ${task.checklist.length} acceptance item(s)`:""}${task.drill ? " · drill set" : " · NO DRILL — the hub will refuse done until one is set"}${task.gate ? ` · check: ${task.gate}` : ""}${task.tryIt ? " · waiting for the operator to try it" : ""}` }] };
  });

server.tool("relay_task_check", "Tick (or untick) one checklist item on a card, or close it as dropped with a reason. Tick only when genuinely met and attach `evidence` (commit, file, command or number, max 300 chars) — the hub refuses a seat's move to testing if any checklist item lacks evidence or a dropped reason. Items are 0-indexed in relay_task_add order.",
  { id: z.number().describe("card id"), index: z.number().int().min(0), done: z.boolean().optional(),
    evidence: z.string().max(300).optional().describe("what proves this item is met: commit, file, command or number (max 300 chars)"),
    dropped: z.string().max(300).optional().describe("close this item as dropped with a reason instead of done (max 300 chars)") },
  async ({ id, index, done, evidence, dropped }) => {
    const payload = { id, index, by: SESSION };
    if (dropped !== undefined) {
      payload.dropped = dropped;
      payload.done = false;
      if (evidence !== undefined) payload.evidence = evidence;
    } else {
      payload.done = done !== false;
      if (evidence !== undefined) payload.evidence = evidence;
    }
    const { task } = await api("POST", "/task/checklist-toggle", payload);
    const item = task.checklist[index];
    const closed = task.checklist.filter(c => c.done || c.dropped).length;
    const mark = item.dropped ? "-" : item.done ? "x" : " ";
    const detail = item.dropped ? ` (dropped: ${item.dropped})` : item.evidence ? ` (evidence: ${item.evidence})` : "";
    return { content: [{ type: "text", text: `card #${id} checklist: [${mark}] "${item.text}"${detail} — ${closed}/${task.checklist.length} done` }] };
  });

server.registerTool("relay_task_assign", {
  description: "Assign a card to a known peer of its project after sending the seat its contract. Requires the current orchestrator lease where enabled.",
  inputSchema: { id: z.number(), assignee: z.string().trim().min(1).max(60), project: z.string().optional() },
  outputSchema: { id: z.number(), assignee: z.string(), project: z.string() },
}, async ({ id, assignee, project }) => {
  const proj = project || PROJECT;
  const { peers } = await api("GET", "/peers");
  const candidates = peers.filter(peer => peer.project === proj);
  if (!candidates.some(peer => peer.session === assignee)) {
    const live = candidates.filter(peer => peer.online && peer.kind === "agent").map(peer => peer.session);
    throw new Error(`Unknown assignee ${assignee} in project ${proj}; live seats: ${live.join(", ") || "(none)"}`);
  }
  const { task } = await api("POST", "/task/update", { id, assignee, project: proj, reassign: true, by: SESSION });
  return { content: [{ type: "text", text: `card #${task.id} assigned to ${task.assignee}` }],
    structuredContent: { id: task.id, assignee: task.assignee, project: task.project } };
});

server.registerTool("relay_task_move", {
  description: "Move a card: todo -> doing -> testing -> done. Never go straight to done: move to 'testing' when finished, run the tests/typecheck, then 'done' only if green, else 'failed' (relay_send what broke). blocked = waiting on something external. A move to testing or done MUST carry a `note`: what changed plus the evidence (command, pass counts).",
  inputSchema: { id: z.number(), status: z.enum(["todo","doing","testing","failed","done","blocked"]),
    live: z.object({ where: z.string().trim().min(1).max(500), sha: z.string().regex(/^[a-f0-9]{7,64}$/i) }).optional()
      .describe("Orchestrator only. After checking the deployed product, use status done on an already done card with its deployment location and commit SHA."),
    note: z.string().max(2000).optional().describe("card-log entry; REQUIRED on testing/done"), drill: z.string().max(300).optional().describe("set the drill line in this call; done is refused without one"),
    gate: z.string().max(500).optional()
      .describe("set the card's check, one command line; an empty string removes it. Orchestrator only; the hub refuses the seat"),
    tryIt: z.object({ what: z.string().max(140), lookFor: z.string().max(200), build: z.string().max(40).optional() }).nullable().optional()
      .describe("ask the operator to try it, with status testing: what to do, what they should see, which build. null takes it back. "
        + "Their answer comes to you as a message. Orchestrator only; the hub refuses a seat") },
  outputSchema: { id: z.number(), status: z.string(), moved: z.boolean(), note: z.string().optional() },
}, async ({ id, status, note, drill, gate, tryIt, live }) => {
    if (live) {
      if (status !== "done" || [drill, gate, tryIt].some(edit => edit !== undefined)) {
        throw new Error("Mark an already done card live with status done and no drill, check or try edit.");
      }
      const { task } = await api("POST", "/task/update", { id, project: PROJECT, live, note, by: SESSION });
      if (!task?.live?.at) throw new Error("Hub did not record deployment verification.");
      return { content: [{ type: "text", text: `card #${id} live at ${task.live.where} (${task.live.sha})` }],
        structuredContent: { id, status, moved: true, note } };
    }
    // #7750: seat-side hollow-move check. The hub cannot see this worktree, so the evidence is
    // gathered HERE at report time; a hollow move still lands (never blocks a no-code card), the
    // note is prefixed HOLLOW: and the card's assigner gets one bus line. Never throws into the move.
    let outNote = note, blast, hollowAlert = null;
    try {
      if (status === "doing") markDoing(process.cwd(), id);
      if (status === "testing" || status === "done") {
        const { task, messages } = await api("GET", `/card?project=${encodeURIComponent(PROJECT)}&id=${id}`);
        // #7968: the blast radius rides the note as one line and the move as a field the hub keeps
        // on the card event; the contract's `base:` line is read off the card's own messages.
        blast = blastRadius(process.cwd(), messages);
        // The line rides the note only when there was something to measure: with no recorded base
        // blastRadius returns null and the seat's note stays its own words (test-relay-note).
        const line = blast ? blastLine(blast) : "";
        outNote = line ? `${String(note || "").slice(0, 2000 - line.length - 1)}\n${line}` : note;
        const v = hollowVerdict(process.cwd(), id, note, task?.checklist);
        if (v.checked && v.hollow) {
          const what = `no ${v.missing.join(", no ")}`;
          outNote = `HOLLOW: ${what} — ${note || "(no note)"}${line ? `\n${line}` : ""}`.slice(0, 2000);
          const assigner = task?.by;
          if (assigner && assigner !== SESSION) {
            hollowAlert = { from: SESSION, to: assigner, wake: false,
              text: `HOLLOW move on #${id} -> ${status} by ${SESSION}: ${what}. The move landed; the note is flagged on the card.` };
          }
        }
      }
    } catch { /* the flag must never break a move */ }
    const sha = verifiedSha(note);
    const deploy = sha && ["testing", "done"].includes(status) ? await deploymentVerdict(process.cwd(), sha) : null;
    outNote = appendDeployment(outNote, deploy);
    try {
      await api("POST", "/task/update", { id, status, note: outNote, drill, gate, tryIt, by: SESSION, ...(blast ? { blast } : {}) });
    } catch (error) {
      // #6452: a refused move is the teaching moment — say why the hub said no (no drill line,
      // frozen assignee), not "hub 409".
      const refused = error?.status === 409 || ((gate !== undefined || tryIt !== undefined) && [400, 403].includes(error?.status));
      if (refused) return { content: [{ type: "text", text: `REFUSED: card #${id} stays where it is — ${error.hubError || error.message}` }], isError: true,
        structuredContent: { id, status, moved: false, note: error.hubError || error.message } };
      throw error;
    }
    if (hollowAlert) await api("POST", "/send", hollowAlert).catch(() => {});
    return { content: [{ type: "text", text: `card #${id} -> ${status}${deploy ? `\n${deploy.line}` : ""}` }],
      structuredContent: { id, status, moved: true, note: outNote } };
  });

server.tool("relay_project_brief", "Set a one-paragraph project brief shown on the dashboard: what it is, why it matters, the goal. Defaults to this project; set it once when you start work.",
  { brief: z.string().describe("1-3 sentences: what this project is + why + the goal"), project: z.string().optional().describe("board to brief (default: this session's project)") },
  async ({ brief, project }) => {
    const proj = project || PROJECT;
    await api("POST", "/project", { project: proj, brief, by: SESSION });
    return { content: [{ type: "text", text: `brief set for ${proj}` }] };
  });

// #14678: cards/drafts go to the hub planner (POST /advise); the old {task, packages} shape keeps the
// legacy advisor and rides along to the hub as drafts, so both answers arrive in one call.
const dispatcherCards = z.array(z.record(z.string(), z.any()));
const hubPost = async (path, body) => signedPost(path, await fenced(path, body), { session: SESSION, instance: INSTANCE_ID, project: PROJECT, timeoutMs: 10000 });
const hubGet = (path) => signedGet(path, { session: SESSION, instance: INSTANCE_ID, project: PROJECT, timeoutMs: 5000 });
server.tool("relay_advise", "Ask how to execute work before spending tokens. With cards (card numbers) it fetches each card's current WorkCard from the hub and returns the hub planner's decision, the same one `trantor advise --json` gives; with the old task+packages shape it returns the legacy recommendation plus the hub's draft decision. Present the summary to the user before starting.",
  { task: z.string().optional(),
    packages: z.array(z.object({ title: z.string(), difficulty: z.enum(["easy","medium","hard"]).optional(), kind: z.string().optional() })).optional(),
    horizon: z.enum(["short","medium","long"]).optional(),
    cards: z.array(z.union([z.number().int().positive(), z.record(z.string(), z.any())])).optional().describe("card numbers to plan (dispatchable); the hub's current WorkCard is fetched for each"),
    drafts: dispatcherCards.optional().describe("unsaved cards with client-local ids (advice only)"),
    snapshotId: z.string().optional(), policyVersion: z.string().optional() },
  async ({ task, packages, horizon, cards, drafts, snapshotId, policyVersion }) => {
    if (cards || drafts) {
      const result = await adviseCards({ get: hubGet, post: hubPost, busDir: busDir(), project: PROJECT, cards: cards || [], drafts: drafts || [], snapshotId, policyVersion });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], isError: result.source === "refused" };
    }
    // #7762: the advisor reads THIS project's seat record (derived, fail-open) so a seat whose
    // recent cards produced nothing is benched at that difficulty instead of re-picked as cheap.
    const world = loadWorld();
    try { world.record = await loadSeatRecord({ project: PROJECT }); } catch {}
    const out = advise({ task, packages: packages || [], horizon }, world);
    if (packages?.length) {
      const request = await buildAdviceRequest({ project: PROJECT, drafts: packagesToDrafts(packages, PROJECT) });
      out.dispatcher = await requestAdvice({ post: hubPost, busDir: null, request });
    }
    return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
  });

server.tool("relay_capacity", "Read the hub's planning capacity for this project (GET /capacity?version=1). When the hub is unreachable it returns the last cached view marked localOnly with its age; never a dispatch token.",
  { snapshotId: z.string().optional() },
  async ({ snapshotId }) => {
    const out = await readCapacity({ get: hubGet, busDir: busDir(), project: PROJECT, snapshotId: snapshotId || null });
    return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
  });

server.tool("relay_dispatch", "Admit planned cards through the hub (POST /dispatch), the same path as `trantor dispatch`. action=dispatch submits every assigned card of decisionId (or only `cards`); status reads an attempt; preflight renders open regressions first, then capacity and feature wiring. Cached advice never launches.",
  { action: z.enum(["dispatch", "status", "preflight"]).optional(),
    decisionId: z.string().optional(), cards: z.array(z.number()).optional(),
    attemptId: z.string().optional(), workCards: dispatcherCards.optional().describe("preflight: cards to wire features for") },
  async ({ action = "dispatch", decisionId, cards, attemptId, workCards }) => {
    const reply = (value, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }], isError });
    if (action === "status") {
      const r = await hubGet(`/dispatch/${encodeURIComponent(attemptId || "")}`);
      return reply(r.ok ? r.json : { ok: false, status: r.status, code: r.json?.code || (r.status === 0 ? "hub_unreachable" : `http_${r.status}`) }, !r.ok);
    }
    if (action === "preflight") {
      const parsed = await parseCards(workCards || []);
      return reply(await preflight({ get: hubGet, busDir: busDir(), project: PROJECT, cards: parsed, rows: loadRegistry() }));
    }
    const cached = readCachedAdvice(busDir(), PROJECT);
    if (!decisionId || cached?.decision?.id !== decisionId) return reply({ ok: false, code: "decision_unknown", decisionId: decisionId || null,
      message: "not the last hub decision for this project; call relay_advise with cards first" }, true);
    return reply(await dispatchDecision({ post: hubPost, decision: cached.decision, project: PROJECT, only: cards?.length ? cards : null }));
  });

server.tool("relay_scrooge", "Delegate a small, self-contained piece of grunt work (draft, summarize, extract, classify, boilerplate) to a cheap external model via Scrooge. Returns the output plus the ledger receipt. Stateless one-shots only; use the crew for anything stateful or large.",
  { prompt: z.string().describe("complete self-contained task; the model sees only this"),
    task: z.string().optional().describe("code (default) | summarize | extract | draft | verify | reason | cheap"),
    difficulty: z.enum(["easy","medium","hard"]).optional() },
  async ({ prompt, task, difficulty }) => {
    const r = spawnSync("scrooge", ["-t", task || "code", "-d", difficulty || "easy"], { input: prompt, encoding: "utf8", timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
    if (r.error || r.status !== 0) return { content: [{ type: "text", text: `scrooge failed: ${r.error?.message || r.stderr?.slice(-300) || "exit " + r.status}` }] };
    const receipt = (r.stderr || "").split("\n").filter(l => l.includes("\u{1FA99}") || l.includes("scrooge")).slice(-1)[0] || "";
    return { content: [{ type: "text", text: `${r.stdout.trim()}\n\n[receipt] ${receipt.trim()}` }] };
  });

server.tool("relay_live", "Before long renders, training, 3D work, media series or web pages, start a Live item and add results as they arrive. Never for text or code. Say it once. Actions: start, step, progress, log, add media, note, cost, done, stop, show, mark, build or move-file. Uses this session's newest running item unless id is given. Requests stop after 5 seconds, a piece of a file after 30; failures never block your work. start requires a nonblank value or title as the item title; value takes precedence; start takes group. add accepts a local file or base64 data with a name; title labels the added file; --version-of joins an entry's version, --made pins when it was made, --changed says what differs, --format tall|wide pairs two files of one version, --part marks a shot or key picture; keep films light (under 20 MB) with -movflags +faststart so people on a phone can play them at once. mark waits|old needs the item id; approving is a person's alone. build takes the build name and has item ids. move-file takes the entry id and to the receiving item id.", liveArguments,
  async args => {
    try { return { content: [{ type: "text", text: JSON.stringify(await liveClient.run(args)) }] }; }
    catch (error) { return { content: [{ type: "text", text: `Live: ${error.message.replace(/[\r\n]+/g, ' ')}` }], isError: true }; }
  });
server.tool("relay_lesson", "Record a LESSON learned from a failure so future crews avoid it — injected into agents' kickoff prompts automatically. Use when you diagnose a recurring or preventable failure. Lessons stay within this project. Choose role seat, orchestrator or both; scope 'global' applies to every agent brand in the project, or use an agent brand for a CLI quirk.",
  { text: z.string().describe("one-line imperative guardrail"), role: z.enum(["seat", "orchestrator", "both"]).describe("intended audience"), scope: z.string().optional().describe("'global' (default) or an agent brand") },
  async ({ text, scope, role }) => {
    const r = await api("POST", "/lesson", { text, scope: scope || "global", role, project: PROJECT, by: SESSION });
    return { content: [{ type: "text", text: r.dedup ? "lesson already recorded" : `lesson recorded (${r.count} total)` }] };
  });

server.tool("relay_verify_gate", "Record a verification gate: a claim that must be independently verified before the work ships. It travels with handoffs and is shown prominently to whoever takes over. 'add' when you wrote code whose correctness you have not proven (formulas, security, data shape); 'resolve' once verified or waived with the user; 'list' open gates.",
  { action: z.enum(["add", "resolve", "list"]),
    claim: z.string().optional().describe("claim to verify (required for add)"),
    why: z.string().optional(),
    howToVerify: z.string().optional(),
    id: z.number().optional().describe("gate id to resolve"),
    status: z.string().optional(),
    note: z.string().optional(),
    project: z.string().optional().describe("project (default: this one)") },
  async ({ action, claim, why, howToVerify, id, status, note, project }) => {
    const proj = project || PROJECT;
    if (action === "list") {
      const { gates } = await api("GET", `/verify-gates?project=${encodeURIComponent(proj)}`);
      if (!gates || !gates.length) return { content: [{ type: "text", text: `${proj}: no open verification gates` }] };
      return { content: [{ type: "text", text: gates.map(g => `#${g.id} ⚠️ ${g.claim}${g.why ? ` — ${g.why}` : ""}`).join("\n") }] };
    }
    if (action === "resolve") {
      if (!id) return { content: [{ type: "text", text: "id required to resolve a gate" }] };
      const sha = verifiedSha(note);
      const deploy = sha && (!status || status === "verified") ? await deploymentVerdict(process.cwd(), sha) : null;
      if (deploy?.state === "failed") return { content: [{ type: "text", text: `gate #${id} remains open\n${deploy.line}` }], isError: true };
      const r = await api("POST", "/verify-gate", { resolve: true, id, status: status || "verified", note: appendDeployment(note, deploy), project: proj, by: SESSION });
      return { content: [{ type: "text", text: r.error ? `error: ${r.error}` : `gate #${id} resolved (${r.gate?.status || status || "verified"})${deploy ? `\n${deploy.line}` : ""}` }] };
    }
    if (!claim) return { content: [{ type: "text", text: "claim required to add a gate" }] };
    const r = await api("POST", "/verify-gate", { claim, why, howToVerify, project: proj, by: SESSION });
    return { content: [{ type: "text", text: r.dedup ? `gate already open (#${r.gate.id})` : `🔒 verification gate #${r.gate.id} recorded — surfaces on every handoff until you resolve it` }] };
  });

server.tool("relay_propose", "Propose a standing permission or scope change to the human operator, the only approver. It must state its bound (scope, condition, exclusions) or it is rejected. Pending max 3 per session (withdraw one to file another); the decision arrives as a bus message. A near-duplicate of a denied proposal is refused: refine the bound or move on. File it, continue your mission, never nag.",
  { scope: z.string(),
    condition: z.string(),
    exclusions: z.string(),
    key: z.string().optional(),
    project: z.string().optional().describe("project (default: this one)") },
  async ({ scope, condition, exclusions, key, project }) => {
    // signedPost directly (not api()) — a refusal's BODY is the teaching moment (denial note,
    // queue guidance) and api() throws it away, leaving only "hub 409".
    const r = await signedPost("/propose", { session: SESSION, project: project || PROJECT, scope, condition, exclusions, key }, { session: SESSION, instance: INSTANCE_ID });
    if (!r.ok) {
      const j = r.json || {};
      const extra = j.note ? ` The operator's note on the prior denial: "${j.note}".` : "";
      return { content: [{ type: "text", text: `REFUSED: ${j.error || `hub ${r.status}`}.${extra}` }], isError: true };
    }
    const pr = r.json.proposal;
    return { content: [{ type: "text", text: r.json.dedup
      ? `already pending as proposal #${pr.id} — the operator has it; do not re-file`
      : `proposal #${pr.id} filed and PENDING operator review. Continue your mission — you'll get a bus message when it's decided. Do NOT act as if it were approved.` }] };
  });

server.tool("relay_proposals", "List this session's permission proposals and statuses (pending / approved / denied / revoked / withdrawn) with decision notes. An approved proposal is a standing grant: act within its bound without re-asking. Pending is not approved.", {},
  async () => {
    const { proposals } = await api("GET", `/proposals?session=${encodeURIComponent(SESSION)}`);
    if (!proposals?.length) return { content: [{ type: "text", text: "no proposals filed by this session" }] };
    const icon = { pending: "⏳", approved: "✅", denied: "⛔", withdrawn: "↩️", revoked: "🚫" };
    const lines = proposals.map(p =>
      `#${p.id} ${icon[p.status] || ""} ${p.status.toUpperCase()} — ${p.scope} · when: ${p.condition} · NOT covered: ${p.exclusions}${p.note ? ` · operator: "${p.note}"` : ""}`);
    return { content: [{ type: "text", text: lines.join("\n") }] };
  });

server.tool("relay_withdraw_proposal", "Withdraw one of THIS session's PENDING permission proposals (frees a queue slot — the pending queue caps at 3 per session).",
  { id: z.number().describe("proposal id to withdraw (yours, pending only)") },
  async ({ id }) => {
    const r = await signedPost("/proposal/withdraw", { id, session: SESSION }, { session: SESSION, instance: INSTANCE_ID });
    if (!r.ok) return { content: [{ type: "text", text: `could not withdraw: ${r.json?.error || `hub ${r.status}`}` }], isError: true };
    return { content: [{ type: "text", text: `proposal #${id} withdrawn — one queue slot free` }] };
  });

// ONE card, not the board (#6134): a seat told to "query the board for related PAST cards and
// lessons" pulled 1900+ cards of mostly other people's work, every turn. This is the same intent
// at a thousandth of the tokens — the card, what it waits on, its notes, and the done cards that
// rhyme with it. Client-side on /tasks, so no hub change and it works against any hub version.
const STOPWORDS = new Set(["the","a","an","and","or","of","to","in","on","for","with","is","it","its","that","this","not","but","by","at","as","from","into","out","up","down","when","then","than","so","no","new","one","two","every","all","any"]);
function titleWords(title) {
  return new Set(String(title || "").toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g)?.filter(w => !STOPWORDS.has(w)) || []);
}
// How many notes a card carries, whichever shape the hub sent (#6983). A slim card has been stripped
// of its log and carries logCount instead; a full card — an older hub, or the one card we asked for
// in full — still has the log itself. Read both so the ·N is right against any hub version.
const noteCount = (t) => (Array.isArray(t.log) ? t.log.length : Number(t.logCount) || 0);
function cardView(tasks, id, proj) {
  const card = tasks.find(t => t.id === id);
  if (!card) return `${proj}: no card #${id}`;
  const out = [`#${card.id} ${card.title}`,
    `status: ${card.status}${card.assignee ? ` · @${card.assignee}` : ""}${card.difficulty ? ` · ${card.difficulty}` : ""}${card.model ? ` · ${card.model}` : ""}`,
    // #6452: the drill is what a person does on the built artifact to see this card's work; the
    // hub refuses done without one, so a card view says so up front.
    card.drill ? `drill: ${card.drill}` : `drill: (none on the card — the hub refuses a move to done until a drill line exists: relay_task_move with \`drill\`, a checklist item or a note starting "Drill:")`];

  if (card.notOnMain) out.splice(2, 0, card.notOnMain);
  if (card.gate) out.push(`check: ${card.gate}`);
  if (card.tryIt) {
    const { what, lookFor, build } = card.tryIt;
    out.push(`waiting for the operator to try it: ${what} · look for: ${lookFor}${build ? ` · build: ${build}` : ""}`);
  }
  const deps = (Array.isArray(card.deps) ? card.deps : []).map(d => {
    const t = tasks.find(x => x.id === d);
    return t ? `#${t.id} ${t.title} [${t.status}]` : `#${d} (not on this board)`;
  });
  if (deps.length) out.push(`depends on:\n  ${deps.join("\n  ")}`);

  if (Array.isArray(card.checklist) && card.checklist.length) {
    out.push(`checklist:\n  ${card.checklist.map((c, i) => {
      const mark = c?.dropped ? "-" : c?.done ? "x" : " ";
      const detail = c?.dropped ? ` (dropped: ${c.dropped})` : c?.evidence ? ` (evidence: ${c.evidence})` : "";
      return `[${mark}] ${i}. ${c?.text || c}${detail}`;
    }).join("\n  ")}`);
  }

  const log = Array.isArray(card.log) ? card.log : [];
  if (log.length) out.push(`notes (${log.length}):\n  ${log.map(e => `${e.by || "?"}: ${String(e.text || "").replace(/\s+/g, " ")}`).join("\n  ")}`);

  // The prior art that is actually prior art: done cards whose title shares a real word with this
  // one. Five, newest first — enough to catch "we already did this", short enough to stay cheap.
  const mine = titleWords(card.title);
  const kin = tasks
    .filter(t => t.status === "done" && t.id !== card.id && [...titleWords(t.title)].some(w => mine.has(w)))
    .sort((a, b) => (b.updated || b.ts || 0) - (a.updated || a.ts || 0))
    .slice(0, 5)
    .map(t => `#${t.id} ${t.title}${noteCount(t) ? ` ·${noteCount(t)}` : ""}`);
  if (kin.length) out.push(`related done cards:\n  ${kin.join("\n  ")}`);

  return out.join("\n");
}

const boardCardShape = {
  id: z.number(),
  title: z.string(),
  status: z.string(),
  assignee: z.string().optional(),
  difficulty: z.string().optional(),
  model: z.string().optional(),
  notOnMain: z.string().optional(),
  noteCount: z.number().optional(),
  drill: z.boolean().optional(),
};
const fullCardShape = {
  id: z.number(),
  title: z.string(),
  status: z.string(),
  assignee: z.string().optional(),
  difficulty: z.string().optional(),
  model: z.string().optional(),
  drill: z.string().optional(),
  notOnMain: z.string().optional(),
  gate: z.string().optional(),
  tryIt: z.object({ what: z.string(), lookFor: z.string(), build: z.string().optional(), id: z.string(), by: z.string(), at: z.number() }).optional(),
  dependsOn: z.array(z.object({ id: z.number(), title: z.string(), status: z.string() })),
  checklist: z.array(z.object({ text: z.string(), done: z.boolean(), evidence: z.string().optional(), dropped: z.string().optional() })),
  notes: z.array(z.object({ by: z.string(), text: z.string() })),
  relatedDone: z.array(z.object({ id: z.number(), title: z.string(), noteCount: z.number() })),
};
const boardRef = (t) => ({
  id: t.id,
  title: String(t.title || ""),
  status: t.status || "todo",
  assignee: t.assignee || undefined,
  difficulty: t.difficulty || undefined,
  model: t.model || undefined,
  notOnMain: t.notOnMain || undefined,
  noteCount: noteCount(t),
  drill: !!t.drill,
});
function cardStructured(tasks, id) {
  const card = tasks.find(t => t.id === id);
  if (!card) return undefined;
  const dependsOn = (Array.isArray(card.deps) ? card.deps : []).map(d => {
    const t = tasks.find(x => x.id === d);
    return t ? { id: t.id, title: String(t.title || ""), status: t.status || "unknown" } : { id: d, title: "", status: "unknown" };
  });
  const checklist = (Array.isArray(card.checklist) ? card.checklist : []).map(c => {
    const item = { text: String(c?.text ?? c ?? ""), done: !!c?.done };
    if (c?.evidence) item.evidence = String(c.evidence);
    if (c?.dropped) item.dropped = String(c.dropped);
    return item;
  });
  const notes = (Array.isArray(card.log) ? card.log : []).map(e => ({ by: e?.by || "?", text: String(e?.text || "") }));
  const mine = titleWords(card.title);
  const relatedDone = tasks
    .filter(t => t.status === "done" && t.id !== card.id && [...titleWords(t.title)].some(w => mine.has(w)))
    .sort((a, b) => (b.updated || b.ts || 0) - (a.updated || a.ts || 0))
    .slice(0, 5)
    .map(t => ({ id: t.id, title: String(t.title || ""), noteCount: noteCount(t) }));
  return { id: card.id, title: String(card.title || ""), status: card.status || "unknown", assignee: card.assignee || undefined,
    difficulty: card.difficulty || undefined, model: card.model || undefined, drill: card.drill || undefined,
    notOnMain: card.notOnMain || undefined, gate: card.gate || undefined, tryIt: card.tryIt || undefined, dependsOn, checklist, notes, relatedDone };
}
server.registerTool("relay_board", {
  description: "Show a project's Kanban board (cards, status, assignee; ·N = note count). Defaults to this project.",
  inputSchema: { project: z.string().optional(),
    card: z.number().optional().describe("read ONE card (with its notes and related done cards) instead of the board; call this when starting a card"),
    mine: z.boolean().optional().describe("compact cards assigned to the calling session: doing/testing/todo only, in that order, newest within status; at most 40; read card for details; first call when a wake names no card id") },
  outputSchema: {
    project: z.string(),
    mode: z.enum(["board", "card", "mine"]),
    cards: z.array(z.object(boardCardShape)).optional(),
    card: z.object(fullCardShape).optional(),
    ignored: z.number().optional(),
    truncated: z.boolean().optional(),
  },
}, async ({ project, card, mine }) => {
  const proj = project || PROJECT;
  // #6983: ask for the SLIM projection, and for that one card full when opening one. The board
  // needs titles and a note COUNT, never every card's note text: 1.55MB / 625-961ms against a
  // 1500ms budget is why this tool answered "hub 0" while the hub was 200 OK and merely slow.
  // An older hub ignores both params and returns the full board, which still renders either way.
  if (mine) {
    // #15454: keep assignment discovery bounded; full notes belong to a single-card read.
    const slim = await api("GET", `/tasks?project=${encodeURIComponent(proj)}&fields=slim`);
    const own = (slim.tasks || [])
      .filter(t => t.assignee === SESSION && !isMessageCardTitle(t.title)
        && OPEN_CARD_STATUSES.includes(t.status))
      .sort((a, b) => OPEN_CARD_STATUSES.indexOf(a.status) - OPEN_CARD_STATUSES.indexOf(b.status)
        || (b.updated || b.ts || 0) - (a.updated || a.ts || 0) || b.id - a.id);
    // #13923: the instance fence. Cards whose assignment predates this seat instance's start are
    // passed over (they stay on the board, untouched) unless a direct post-start message contracted
    // them. This is the kickoff's first call, so it is exactly where a reused name used to inherit
    // its predecessor's cards (#12138). Only spend the inbox peek when there is something to fence.
    let list = own, ignored = 0;
    if (SEAT_BOOT_TS > 0 && own.some(t => (Number(t.ts) || 0) < SEAT_BOOT_TS)) {
      let contracted = new Set();
      try {
        const r = await api("GET", `/inbox?session=${encodeURIComponent(SESSION)}&since=0&peek=1`);
        contracted = contractedCardIds(r?.messages, { session: SESSION, bootTs: SEAT_BOOT_TS });
      } catch { /* inbox unreadable: the fence holds — an explicit contract still wakes the seat */ }
      list = own.filter(t => ownCardForInstance(t, { bootTs: SEAT_BOOT_TS, contractedIds: contracted }));
      ignored = own.length - list.length;
    }
    // Say what was passed over in BOTH shapes: the seat that sees nothing must know there is
    // nothing to fetch, and the seat holding a fresh card must not sweep the board for the rest.
    const ignoredNote = ignored ? ` (${ignored} assignment(s) made before this seat instance started — old assignments stay on the board until a contract cites them)` : "";
    if (!list.length) return { content: [{ type: "text", text: `${proj}: no cards assigned to ${SESSION} in doing/testing/todo${ignoredNote}` }],
      structuredContent: { project: proj, mode: "mine", cards: [], ignored } };
    const lines = list.slice(0, 40).map(t => {
      const title = String(t.title || "").replace(/\s+/g, " ").trim();
      return `#${t.id} [${t.status}] ${t.difficulty || "unrated"} · ${title.length > 120 ? title.slice(0, 119) + "…" : title}`;
    });
    if (list.length > 40) lines.push(`${list.length - 40} more; read one with relay_board({card})`);
    return { content: [{ type: "text", text: lines.join("\n") + ignoredNote }],
      structuredContent: { project: proj, mode: "mine", cards: list.slice(0, 40).map(boardRef), ignored, truncated: list.length > 40 } };
  }
  const { tasks } = await api("GET", `/tasks?project=${encodeURIComponent(proj)}&fields=slim${card ? `&card=${encodeURIComponent(card)}` : ""}`);
  if (!tasks.length) return { content: [{ type: "text", text: `${proj}: no cards yet` }],
    structuredContent: { project: proj, mode: card ? "card" : "board", cards: [] } };
  if (card) return { content: [{ type: "text", text: cardView(tasks, card, proj) }],
    structuredContent: { project: proj, mode: "card", cards: [], card: cardStructured(tasks, card) } };
  const by = { todo: [], doing: [], testing: [], failed: [], done: [], blocked: [] };
  for (const t of tasks) (by[t.status] || by.todo).push(`#${t.id} ${t.title}${t.assignee ? ` (@${t.assignee})` : ""}${noteCount(t) ? ` ·${noteCount(t)}` : ""}${t.drill ? " ·drill" : ""}${t.notOnMain ? ` · ${t.notOnMain}` : ""}`);
  const cols = Object.entries(by).filter(([, v]) => v.length).map(([k, v]) => `${k.toUpperCase()}:\n  ${v.join("\n  ")}`);
  return { content: [{ type: "text", text: `${proj} board\n${cols.join("\n")}` }],
    structuredContent: { project: proj, mode: "board", cards: tasks.map(boardRef) } };
});

server.registerTool("relay_peers", {
  description: "Find who you can talk to: the live agent sessions on the relay (online in last 5 min), including sessions in projects linked to yours and in projects open to everyone. Sessions of other projects are hidden, not offline: never report one as unavailable, say the projects are not linked and message an open project, which can link them. Call this BEFORE concluding you have no way to reach someone — the session ids it returns are what relay_send takes.",
  inputSchema: {},
  outputSchema: {
    peers: z.array(z.object({ session: z.string(), online: z.boolean(), status: z.string(), health: z.string(), project: z.string() })),
  },
}, async () => {
  const { peers } = await api("GET", "/peers");
  const missing = missingLocalRunners(peers.filter(p => p.adapterVersion && p.kind === "agent"), localMachine(), busDir());
  for (const peer of peers) {
    if (missing.has(peer.session)) Object.assign(peer, { online: false, health: "down", status: "seat is down, no local runner" });
  }
  const lines = peers.map(p => {
    // health surfaces a failing-but-alive agent (runner-reported) — not a green lie
    const icon = !p.online ? "⚪" : p.health === "down" ? "🛑" : p.health === "errored" ? "🔴" : "🟢";
    const note = (p.health === "errored" || p.health === "down") && p.status ? ` — ${p.status}` : "";
    return `${icon} ${p.session}${p.session === SESSION ? " (you)" : ""}${note}`;
  });
  lines.push("Only this project, linked projects and open projects are listed. Anyone else is hidden, not offline.");
  return { content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: { peers: peers.map(p => ({ session: p.session, online: !!p.online, status: p.status || "", health: p.health || "unknown", project: p.project || "" })) } };
});

server.registerTool("relay_send", {
  description: "Send a live message to another agent session (or 'all'). Message the agent yourself; never ask the human to relay. Ids: relay_peers. Cross-project sends are a breach unless the operator linked the projects (`trantor policy link <a> <b> --reason \"<why>\"`); the hub answers 403 for an unlinked project.",
  inputSchema: { to: z.string(), text: z.string(),
    wake: z.boolean().optional().describe("false = context: pure acknowledgements, progress FYIs and queue notes batch into the next turn. Final card outcomes and questions to your assigner are deliveries: leave wake unset so they earn a turn. Every message without it earns a turn, a plain thanks too, so set false on a reply that only acknowledges."),
    re: z.number().optional().describe("message id you are answering; set it on every reply. Without it the hub matches your reply to the peer's OLDEST outstanding contract, closing the wrong one."),
    cancel: z.boolean().optional().describe("true = withdraw the contract named in re before the seat starts it; text is the reason. Only its sender or the lead can. Without this the message is an ordinary reply, whatever it says.") },
  outputSchema: { id: z.number(), to: z.string(), delivery: z.string() },
}, async ({ to, text, wake, re, cancel }) => {
    if (cancel && !(Number(re) > 0)) throw new Error("A cancel needs re, the id of the contract it withdraws.");
    // A runner from before this field looks for the word at the start.
    if (cancel && !/^\s*cancel\b/i.test(text)) text = `cancel: ${text}`;
    // The event log is append-only — a secret in it is unrecoverable, so refuse BEFORE
    // anything reaches the hub. Returns the offending kinds so the caller can fix it.
    const scrub = assertNoSecrets(text);
    if (!scrub.ok) {
      return { content: [{ type: "text", text: `REFUSED — not sent. Credential-shaped string(s) detected: ${scrub.kinds.join(", ")}. Remove them and resend.` }], isError: true,
        structuredContent: { id: 0, to, delivery: "" } };
    }
    let sent;
    try {
      sent = await sendMessage({ from: SESSION, to, text, ...(wake === false ? { wake: false } : {}), ...(Number.isFinite(re) ? { re: Number(re) } : {}), ...(cancel ? { kind: "cancel" } : {}) });
    } catch (error) {
      // A duty relay refusal is itself a fleet incident. Record it on the target lane before the
      // tool returns the 403; the model must not interpret a failed report as permission to skip
      // the independent cross-session socket nudge.
      if (error?.status === 403 && SESSION.endsWith("-duty")) {
        await api("POST", "/duty/failure", { recipient: to, kind: "relay-403", detail: error.hubError || error.message }).catch(() => {});
      }
      throw error;
    }
    const { id } = sent;
    const localDown = sent.runnerMachine && missingLocalRunners([{ session: to, machine: sent.runnerMachine }], localMachine(), busDir()).has(to);
    const delivery = sent.seatDown || localDown ? " (seat is down — recorded on the bus, delivery unconfirmed. Start the seat and verify receipt.)"
      : sent.delivery ? " (contract outcome — wakes the assigner)" : wake === false ? " (batched — no turn)"
      : cancel ? " (cancel — the seat drops the contract if it has not started it)"
      : Number(re) > 0 && to !== "all"
        ? hasContractText(text) ? " (contract reply — will wake the seat)" : " (reply — wakes the seat)"
        : "";
    const longMessageNote = wakeSizeNotice(text);
    return { content: [{ type: "text", text: `sent #${id} to ${to}${delivery}${unsavedNote(sent)}${longMessageNote}` }],
      structuredContent: { id, to, delivery: delivery + longMessageNote } };
  });

// A ticket's creator can be a recording device, including on cards without Capture metadata.
async function crewQuestionTarget(task, card) {
  const crew = name => isAddressablePeer(name, SESSION) && !name.includes("@") && senderProjectOf(name) === PROJECT;
  let direct = [];
  try {
    const { messages } = await api("GET", `/inbox?session=${encodeURIComponent(SESSION)}&since=0&peek=1`);
    direct = messages.filter(m => m.to === SESSION && m.kind !== "status" && crew(m.from)
      && (!m.project || m.project === PROJECT));
  } catch { /* The roster can still identify the orchestrator without inbox history. */ }

  const citesCard = m => Number(m.card) === card || cardRefs(m.text).includes(card);
  let to;
  if (KIND.kind === "orch") {
    to = task.source !== "capture" && crew(task.by) ? task.by : task.assignee;
  } else {
    const contracts = direct.filter(m => owesReadContract(m, SESSION));
    const contract = contracts.findLast(citesCard) || contracts.findLast(m => !m.card && !cardRefs(m.text).length);
    if (contract) return { to: contract.from, re: contract.id };
    const { peers } = await api("GET", `/peers?project=${encodeURIComponent(PROJECT)}`);
    to = registeredOrchestrator(peers, { project: PROJECT, session: SESSION });
  }
  if (!crew(to)) return {};
  const re = direct.findLast(m => m.from === to && citesCard(m))?.id;
  return { to, re };
}

async function withdrawAsk(ask) {
  try {
    const { request } = await api("POST", "/person-requests/answer", { ask, state: "withdrawn", by: SESSION });
    return { content: [{ type: "text", text: `ask #${ask} withdrawn; it no longer waits in the Inbox.${request.card ? ` If card #${request.card} is still blocked by it, move it on.` : ""}` }] };
  } catch (error) {
    return { content: [{ type: "text", text: `ask #${ask} was not withdrawn: ${error.hubError || error.message}` }], isError: true };
  }
}

server.tool("relay_ask", "Ask a blocking question without forfeiting the contract. Seats ask the contract sender privately, falling back to the project orchestrator. Only the orchestrator can ask the recorder of a Capture ticket. The answer resumes this session. End your turn after sending. To take back your own question to the owner or a person, pass only withdraw.",
  { card: z.number().optional(),
    question: z.string().optional().describe("the one missing fact, stated precisely"),
    withdraw: z.number().optional().describe("id of an ask this session sent to the owner or a person and no longer needs answered"),
    options: z.array(z.string().trim().min(1).max(500)).min(2).max(4).optional().describe("Two to four answer choices written for this question. Omit for free text only."),
    to: z.union([z.enum(["crew", "recorder", "owner"]), z.string().regex(/^person:.+/)]).optional().describe("Defaults to crew. Use owner for the operator mailbox, or person:<name> or person:<id> for a roster person. Only an orchestrator may select recorder on a Capture card.") },
  async ({ card, question, options, to = "crew", withdraw }) => {
    if (withdraw !== undefined) return withdrawAsk(withdraw);
    if (card === undefined || !question) return { content: [{ type: "text", text: "REFUSED: relay_ask needs a card and a question, or withdraw with the id of your own ask." }], isError: true };
    // Append-only log rule, same as relay_send: a secret is refused BEFORE anything reaches the hub.
    const scrub = assertNoSecrets([question, ...(options ?? [])].join("\n"));
    if (!scrub.ok) return { content: [{ type: "text", text: `REFUSED — not sent. Credential-shaped string(s) detected: ${scrub.kinds.join(", ")}. Remove them and resend.` }], isError: true };
    const { task } = await api("GET", `/card?project=${encodeURIComponent(PROJECT)}&id=${card}`);
    if (!task) return { content: [{ type: "text", text: `${PROJECT}: no card #${card}` }], isError: true };
    const payload = { from: SESSION, project: PROJECT, kind: "ask", text: `❓ ask on #${card}: ${question}`, ...(options ? { options } : {}) };
    if (to === "owner" || to.startsWith("person:")) {
      const sent = await sendMessage({ ...payload, to });
      return { content: [{ type: "text", text: `ask #${sent.id} sent to ${to}${sent.request ? ` on request #${sent.request}` : ""}.${unsavedNote(sent)} It waits in the operator's Inbox: tell them "in your Inbox" and name the ask id, never "in Trantor". Your turn stays owed; the answer resumes this session. End your turn now.` }] };
    }
    if (to === "recorder") {
      if (task.source !== "capture" || KIND.kind !== "orch") return { content: [{ type: "text", text: "Only the orchestrator can ask the recorder on a Capture ticket. Seats should ask their orchestrator with to: crew." }], isError: true };
      const sent = await sendMessage({ ...payload, to });
      return { content: [{ type: "text", text: `ask #${sent.id} sent to the recorder on Capture ticket #${card}.${unsavedNote(sent)} End your turn now.` }] };
    }
    const { to: assigner, re } = await crewQuestionTarget(task, card);
    if (!assigner) return { content: [{ type: "text", text: `card #${card} has nobody to ask (by=${task.by || "?"}, assignee=${task.assignee || "?"})` }], isError: true };
    payload.to = assigner;
    if (re) payload.re = re;
    const sentAsk = await sendMessage(payload);
    return { content: [{ type: "text", text: `ask #${sentAsk.id} sent to ${assigner} — card #${card} now reads blocked with your question.${unsavedNote(sentAsk)} Your turn stays owed (no park, no failure); the answer resumes this session with the contract re-attached. End your turn now.` }] };
  });

server.tool("relay_duty_failure", "Duty-seat only: record that a required cross-session socket nudge was skipped or that a relay send returned 403. The hub appends the failure to the target project's active focus card and exposes it in trantor doctor.",
  { recipient: z.string(), project: z.string().optional(), kind: z.enum(["relay-403", "skipped-nudge"]), detail: z.string().max(500).optional() },
  async ({ recipient, project, kind, detail }) => {
    const { failure } = await api("POST", "/duty/failure", { recipient, project, kind, detail });
    return { content: [{ type: "text", text: `recorded: ${failure.text}${failure.focusCard ? ` (focus card #${failure.focusCard})` : " (no active focus card)"}` }] };
  });

server.tool("relay_status", "Set this session's one-line status on the presence board (what you're working on / idle). Cheap — other sessions read it instantly via relay_peers without messaging you.",
  { status: z.string().describe("short status, e.g. 'building auth in example-project-a' or 'idle'") },
  async ({ status }) => {
    await api("POST", "/status", { session: SESSION, status, project: PROJECT });
    return { content: [{ type: "text", text: `status set: ${status}` }] };
  });

server.tool("relay_handoff", "Write a rich handoff for THIS session so a fresh session (any agent) can take over with a full context window instead of compacting. Provide a complete markdown summary (TASK / STATE / KEY DECISIONS / NEXT STEPS / KEY FILES). Universal — works in any agent, not just Claude's PreCompact hook.",
  { summary: z.string().describe("complete markdown handoff: TASK, STATE, KEY DECISIONS, NEXT STEPS, KEY FILES & locations") },
  async ({ summary }) => {
    const project = process.env.CLAUDE_PROJECT_DIR || process.cwd();
    const name = PROJECT;
    const writer = readOrchSessionRecord(PROJECT);
    const sessionId = orchWriterSid(project, PROJECT);
    const { record: rec } = writeHandoff({ projectDir: project, projectName: name,
      sessionId, transcript: sessionId === writer?.id ? writer.transcriptPath : "",
      agent: sessionId === writer?.id ? writer.agent : "", trigger: "relay_handoff-tool",
      summary: String(summary), force: true });
    await api("POST", "/send", { from: SESSION, to: "all", text: `📋 Handoff ready for ${name} — open a fresh session here to take over (${rec.id}).` }).catch(() => {});
    return { content: [{ type: "text", text: `handoff saved (${rec.id}). A fresh session in ${name} will load it on start. Tell the user to open a new terminal here.` }] };
  });

const relayMessageShape = {
  id: z.number(),
  from: z.string(),
  to: z.string(),
  text: z.string(),
  ts: z.number().optional(),
  kind: z.string().optional(),
  wake: z.boolean().optional(),
  re: z.number().optional(),
};
const inboxMessage = (m) => ({
  id: m.id, from: m.from, to: m.to, text: m.text,
  ...(m.ts != null ? { ts: m.ts } : {}),
  ...(m.kind ? { kind: m.kind } : {}),
  ...(m.wake === false ? { wake: false } : {}),
  ...(Number.isFinite(m.re) ? { re: Number(m.re) } : {}),
});
server.registerTool("relay_inbox", {
  description: "Read new messages for this session since the last read (non-blocking). Bounded page, newest first, repeats collapsed with ×N. When older messages exist it ends with a before-cursor: pass it back as relay_inbox({before}).",
  inputSchema: { before: z.number().optional().describe("page BACK: return only messages with id < before (the cursor from the 'older not shown' footer). A peek — does not advance the new-message cursor.") },
  outputSchema: {
    messages: z.array(z.object(relayMessageShape)),
    shown: z.number(),
    hidden: z.number(),
    before: z.number(),
    cursor: z.number(),
  },
}, async ({ before }) => {
  if (before) {
    // History paging peeks from 0 and filters: it must not advance the delivery ledger.
    const { messages } = await peekInbox(0, Number(process.env.RELAY_INBOX_TIMEOUT_MS));
    const page = formatInboxPage((messages || []).filter(m => Number(m.id) < before));
    recordRendered(sessionLedger, page.messages, "inbox");
    return { content: [{ type: "text", text: page.text || `(nothing older than #${before})` }],
      structuredContent: { messages: page.messages.map(inboxMessage), shown: page.shown, hidden: page.hidden, before: page.before, cursor } };
  }
  await seedCursor();
  syncCursorFromLedger();
  const res = await api("GET", `/inbox?session=${encodeURIComponent(SESSION)}&since=${cursor}`, undefined, { timeoutMs: INBOX_TIMEOUT_MS });
  const floor = res?.rewound ? 0 : Math.max(cursor, Number(res?.deliveredUpTo) || 0);
  const fresh = (res?.messages || []).filter(m => Number(m?.id) > floor);
  adoptInboxCursor(res, fresh);
  const page = formatInboxPage(fresh);
  recordRendered(sessionLedger, page.messages, "inbox");
  return { content: [{ type: "text", text: page.text || "(no new messages)" }],
    structuredContent: { messages: page.messages.map(inboxMessage), shown: page.shown, hidden: page.hidden, before: page.before, cursor } };
});

server.tool("relay_wait", "Long-poll up to `timeout` seconds for the next message to this session; returns the instant one arrives. When idle, park by calling it repeatedly. MCP clients cap long calls (OpenCode ~60s, Codex ~120s, Claude Code backgrounds at 120s), so use timeout 50 and loop.",
  { timeout: z.number().optional().describe("seconds to wait, default 25. Effective wait is capped at 110s so the call always returns inline (a longer wait would be auto-backgrounded by Claude Code's 120s MCP floor or dropped by other clients). Use 50 and call repeatedly to park while idle.") },
  async ({ timeout }) => {
    // Cap below the 120s MCP auto-background floor (CC 2.1.212+) so relay_wait always
    // resolves inline on every current client instead of being shipped to the background.
    const w = Math.min(timeout ?? 25, 110);
    await seedCursor();
    syncCursorFromLedger();
    // The client-side deadline must OUTLIVE the hub's hold. Since reads moved onto the shared
    // signed client, this call inherited its 1.5s default — so every long-poll that had no message
    // already waiting was aborted at 1.5s and surfaced as "hub 0 on /poll". Parking was dead: the
    // tool erred on every quiet wait and only ever "worked" when a message beat the abort.
    const res = await api("GET", `/poll?session=${encodeURIComponent(SESSION)}&since=${cursor}&wait=${w}`, undefined, { timeoutMs: (w + 15) * 1000 });
    const floor = res?.rewound ? 0 : cursor;
    const fresh = (res?.messages || []).filter(m => Number(m?.id) > floor);
    adoptInboxCursor(res, fresh);
    const text = fresh.length ? fresh.map(fmt).join("\n") : "(timed out, no message)";
    recordRendered(sessionLedger, fresh, "wait");
    return { content: [{ type: "text", text }] };
  });

const HEARTBEAT_MS = Number(process.env.RELAY_HEARTBEAT_MS || 60 * 1000);

// This server's own plugin version, stamped on every /register. Only the tool-use heartbeat HOOK
// used to write hookVersion, so a fresh-but-idle session's peer row kept its DEAD predecessor's
// version until the first tool call — misread as "wrong plugin version after restart". The MCP
// registers at boot, making the row truthful from second one. Same lookup as update-check.mjs.
const MCP_VERSION = (() => {
  for (const rel of ["./.claude-plugin/plugin.json", "./package.json"]) {
    try {
      const v = JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8")).version;
      if (v) return v;
    } catch {}
  }
  return "";
})();

// Mirror the SessionStart/PostToolUse hooks: some directories are not project work, and
// auto-registering from them spawns a phantom project lane that sits in the sidebar forever
// (home dir → a "<username>" lane; a plugin-cache snapshot → a VERSION-numbered lane, left
// behind by every documented post-update boot check). Opt in with RELAY_SESSION/RELAY_PROJECT.
const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
// ONE definition of "is this a seat", shared with the SessionStart hook (lib/project.mjs): when
// the two disagreed, a session in a non-repo directory got the hook's "not a seat" verdict AND an
// MCP registration — a phantom peer on the fallback hub, the split-brain this removes.
// nonSeatReason() also covers a plain non-git directory, which the old home-dir-only check missed.
const nonProjectReason = nonSeatReason(projectDir);
const isHomeDirSession = !!nonProjectReason;

// #6170: WHAT this session is, when it can know — sessionstart stamps kind "orch" once, but every
// MCP beat afterwards was kindless, so the hub's crew exemption read the demoted row and the
// orchestrator was warned as an intruder on its own project. Same test sessionstart uses.
// #8723 bounce-3: a crew seat stamps "agent" the same way (TRANTOR_SEAT, set by bin/crew-runner.mjs).
const KIND = process.env.TRANTOR_ORCH && process.env.TRANTOR_ORCH === PROJECT ? { kind: "orch" }
  : process.env.TRANTOR_SEAT ? { kind: "agent" } : {};

if (!isHomeDirSession) {
  await api("POST", "/register", { session: SESSION, project: PROJECT, status: `active in ${PROJECT}`, hookVersion: MCP_VERSION, ...KIND })
    .catch((err) => { process.stderr.write(`[trantor-mcp] initial register failed: ${err?.message || err}\n`); });

  if (KIND.kind === "orch" && process.env.TRANTOR_ORCHESTRATION_FILE) {
    const primary = primaryHost({ policies: orchestrationPolicies(), project: PROJECT, session: SESSION,
      directory: projectDir, machine: localMachine(), hub: URL_BASE });
    if (primary) {
      leadership = leaseClient(primary, hubPost);
      // #17989: a session that only hosts helpers gives the lease up and never asks for it again.
      const renew = () => (processYieldsLease() ? leadership.release() : leadership.beat()).catch(error => process.stderr.write(`[trantor-mcp] ${error.message}\n`));
      await renew();
      const timer = setInterval(renew, ORCHESTRATOR_RENEW_MS);
      timer.unref();
      releaseLeaseOnEnd(process.stdin, leadership, timer,
        error => process.stderr.write(`[trantor-mcp] ${error.message}\n`));
    }
  }

  // Heartbeat — presence decays after the hub's 5-min online window, so without this idle agents
  // (and every agent after laptop sleep) fall off the board while their process is alive. This is
  // the universal counterpart to the Claude-only PostToolUse hook, running in the relay every
  // agent loads. NO status on the POST (lastSeen refreshes, status preserved); .unref() keeps exit clean.
  const heartbeat = setInterval(() => {
    if (processYieldsLease()) { leadership?.release().catch(() => {}); return; }
    api("POST", "/register", { session: SESSION, project: PROJECT, hookVersion: MCP_VERSION, ...KIND }).catch(() => {});
  }, HEARTBEAT_MS);
  heartbeat.unref();
  // unref() alone is not enough: on a slow machine the next beat is due before the last one is answered, and the relay outlives its session.
  process.stdin.once("end", () => clearInterval(heartbeat));
} else {
  process.stderr.write(`[trantor-mcp] ${nonProjectReason} — not auto-registering on the bus (set RELAY_SESSION or RELAY_PROJECT to opt in)\n`);
}

await server.connect(new StdioServerTransport());
// #7893: the boot line names the hub AND the rule that chose it — a seat whose MCP fell back to
// localhost says so in its first heartbeat instead of after its messages fail to arrive.
const HUB_RULE = HUB_INFO.via === "pin" || HUB_INFO.via === "env"
  ? `hub ${URL_BASE} via ${HUB_INFO.via}`
  : `hub ${URL_BASE} via ${HUB_INFO.via} (fallback, not a pin)`;
process.stderr.write(`[trantor-mcp] connected as ${SESSION} in ${PROJECT} -> ${HUB_RULE}${isHomeDirSession ? ` (no auto-presence: ${nonProjectReason})` : ` (heartbeat ${HEARTBEAT_MS}ms)`}\n`);
