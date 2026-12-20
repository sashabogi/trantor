#!/usr/bin/env node
// trantor SessionStart hook — every session registers with the hub and gets a roster of OTHER live
// sessions injected, so independent sessions discover each other. Config: env RELAY_URL →
// ~/.agent-bus/config.json → http://127.0.0.1:4477. Identity: RELAY_SESSION → "<hostname>:<basename(cwd)>".
import { readFileSync, existsSync, appendFileSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { homedir, hostname } from "node:os";
import { execSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveProject, hostId, resolveHubInfo, knownProjects, nonSeatReason, nestedProjects, readConfig as readBusConfig, handoffDir, readOrchSession, writeOrchSession, busDirFor } from "../lib/project.mjs";
import { sameSessionInstances } from "../lib/session-instances.mjs";
import { formatSubagentManifest } from "../lib/subagent-manifest.mjs";
import { updateAvailable, maybeNotifyDesktop, readConfig } from "./lib/update-check.mjs";
import { renderStateBlock, capSummary } from "./lib/handoff.mjs";
import { stateTurnLabel, handoffFactsBlock } from "./lib/handoff-facts.mjs";
import { loadPendingHandoff } from "./lib/handoff-claims.mjs";
import { maybeCheckBalances } from "./lib/balance-check.mjs";
import { getJSON, signedGet, signedPost, loadIdentity } from "./lib/api.mjs";
import { ledgerPaths, ensureStart, anchorCursor, readCursor, writeCursor } from "./lib/inbox-ledger.mjs";
import { ensureEnrolled } from "../lib/enroll.mjs";
import { HUB_DOWN_LINE, loopbackUrl, shouldWarnUnpinned, wantsBuildDoctrine } from "./lib/start-gates.mjs";
import { memoryStartLine } from "./lib/memory-start.mjs";
import { staleResumeLine } from "./lib/cc-signals.mjs";
import { machineLabel } from "../lib/machine-label.mjs";
import { reportHerdrSessionResume } from "../lib/herdr-integration.mjs";
import { orchestratorResumeArgv } from "../bin/crew/open.mjs";

import { buildDoctrineShortForm } from "../lib/build-rules.mjs";
import { formatCapacityInventory, formatCapacityUnavailable } from "../lib/capacity-inventory.mjs";
import { localMachineIds } from "../lib/kimi-auth.mjs";
import { standingRulesBlock, wantsStandingRules, writeCounter } from "../lib/standing-rules.mjs";

function nowSec() { try { return Number(execSync("date +%s", { encoding: "utf8" }).trim()) || 0; } catch { return 0; } }

async function reportRestoredHerdrSession({ source, project, sessionId, transcriptPath, isOrchPane, isPrintRun }) {
  const pane = process.env.HERDR_PANE_ID || "";
  if (source !== "startup" || !isOrchPane || isPrintRun || !sessionId || !process.env.HERDR_ENV || !pane) return;
  try {
    const listed = spawnSync("herdr", ["agent", "list"], { encoding: "utf8", timeout: 1500 });
    if (listed.status !== 0) return;
    const agents = JSON.parse(listed.stdout || "{}")?.result?.agents;
    const restored = Array.isArray(agents) && agents.find(a => a?.pane_id === pane)?.agent_session?.value;
    if (!restored || restored === sessionId) return;
    const root = dirname(dirname(fileURLToPath(import.meta.url)));
    const resumeArgv = orchestratorResumeArgv({ root, project, env: process.env }, sessionId);
    const reported = await reportHerdrSessionResume({ pane, sessionId, transcriptPath, resumeArgv });
    if (reported) process.stderr.write(`[trantor] restored herdr pane ${pane} now follows session ${sessionId}\n`);
  } catch {}
}

function readStdin() {
  return new Promise(res => { let d = ""; process.stdin.setEncoding("utf8");
    process.stdin.on("data", c => (d += c)); process.stdin.on("end", () => res(d));
    setTimeout(() => res(d), 100); });
}
// Hub reads/writes through the shared client (TDD §8), ALL signed: signedPost closes the self-asserted
// `from` hole, signedGet survives RELAY_AUTH=enforce. A down hub resolves to {} and the session lives on (fail-open, §9 #10).
async function jget(u, session) { const r = await signedGet(u, { timeoutMs: 2500, session }); return r.ok ? (r.json || {}) : {}; }
async function jpost(u, b, session) { return (await signedPost(u, b, { session, timeoutMs: 2500 })).ok; }

// Strip control chars from untrusted injected text so the hook's JSON stdout (which
// Claude Code parses) stays valid. Keeps tab/newline/CR; replaces 0x00-0x1F (minus
// those), DEL, and the JS line/paragraph separators.
function sanitize(s) {
  let out = "";
  for (const ch of String(s ?? "")) {
    const c = ch.codePointAt(0);
    const bad = (c < 0x20 && c !== 9 && c !== 10 && c !== 13) || c === 0x7f || c === 0x2028 || c === 0x2029;
    out += bad ? " " : ch;
  }
  return out;
}

// #5645 injection cap — #8222: the writer persists rec.summary UNCAPPED (a JSON record has no
// context budget), so this reader is the ONLY place the ~4KB injection budget is enforced. The cut
// is section-aware (TASK / STATE / OPEN THREADS survive; KEY DECISIONS / KEY FILES elide) and the
// pointer names the full record for whatever was dropped.
const HANDOFF_INJECT_CAP = 4096;
function capHandoffSummary(handoff) {
  let s = String(handoff?.summary || "");
  const marker = s.indexOf("\n---\n## Verbatim recent exchange");
  if (marker > 0) s = s.slice(0, marker);
  if (s.length <= HANDOFF_INJECT_CAP) return s;
  let ptr = `\n\n…(summary capped at ${HANDOFF_INJECT_CAP} chars — full record: ${join(handoffDir(), `${handoff.id}.json`)}`;
  if (handoff.transcript_path) ptr += ` · full transcript: ${handoff.transcript_path}`;
  return capSummary(s, HANDOFF_INJECT_CAP) + ptr;
}

// #15450: the whole handoff block is capped too. The summary cap alone left the state, facts, git
// status and sub-agent manifest unbounded: a 53 KB handoff buried a 915-character orchestrator role.
const HANDOFF_BLOCK_CAP = Number(process.env.TRANTOR_HANDOFF_BLOCK_CAP) || 12000;
let handoffChars = { raw: 0, injected: 0 };
function capHandoffBlock(text, handoff) {
  if (text.length <= HANDOFF_BLOCK_CAP) return text;
  const close = `</trantor-handoff>\n`;
  const ptr = `\n…(handoff capped at ${HANDOFF_BLOCK_CAP} of ${text.length} chars — full record: ${join(handoffDir(), `${handoff.id}.json`)}${handoff.transcript_path ? ` · full transcript: ${handoff.transcript_path}` : ""})\n`;
  const room = HANDOFF_BLOCK_CAP - ptr.length - close.length;
  const cut = text.lastIndexOf("\n", room);
  return text.slice(0, cut > 0 ? cut : room) + ptr + close;
}

// Fail-silent wrapper for the optional #4214 resources detection lib (hooks/lib/resources.mjs).
// A throwing detector — or a half-landed lib whose export isn't a function yet — must never break
// session start; this returns dft on any error. The lib is itself fail-silent, this is defense-in-depth.
function safeInv(fn, dft = []) { try { const r = fn(); return r == null ? dft : r; } catch { return dft; } }

// Session title for the picker / `claude --resume`: "<project> · <current work>", so sessions started
// with the same first prompt are distinguishable. SessionStart has no mid-session rename.
function sessionTitleFrom(project, cu) {
  let work = "";
  if (cu) {
    // prefer real work cards (doing → testing → todo), skipping transient cc-subagent infra cards which
    // would otherwise dominate "most recent" and make every session title noise; then the project brief.
    const real = a => (Array.isArray(a) ? a.filter(t => t.source !== "cc-subagent") : []);
    const first = a => (a.length ? a[0].title : "");
    work = first(real(cu.doing)) || first(real(cu.testing)) || first(real(cu.todo)) || cu.brief || "";
  }
  work = String(work || "").replace(/\s+/g, " ").trim()
    .replace(/^v?\d+\.\d+\.\d+\s*[:—–•·-]\s*/i, "");   // drop a leading release-version prefix (just noise here)
  if (work.length > 44) work = work.slice(0, 43).trimEnd() + "…";
  return sanitize(work ? `${project} · ${work}` : project).slice(0, 90);
}

let additionalContext = "";
let userBanner = "";   // shown to the USER in-terminal via the hook's `systemMessage` (not model-only context)
let sessionTitle = "";  // picker / --resume / mobile title — set to "<project> · <current work>" below
let userTitle = "";     // a title the USER set explicitly (--name / rename); never override it
try {
  let source = "", stdinObj = {};
  try { stdinObj = JSON.parse((await readStdin()) || "{}"); source = stdinObj.source || ""; } catch {}
  const isPrintRun = String(process.env.CLAUDE_CODE_ENTRYPOINT || "cli").startsWith("sdk-");
  // #14892: runner seats read their assigned card; orchestrator catch-up conflicts with that contract.
  const isPrintSeat = isPrintRun && !!process.env.RELAY_AGENT;
  userTitle = (stdinObj && stdinObj.session_title) ? String(stdinObj.session_title) : "";   // user already named it
  // input.cwd FIRST, matching hooks/prompt-focus.mjs. When they disagreed, two hooks in ONE
  // session resolved two different projects — and therefore two different hubs — so half a
  // session's work recorded on a hub nobody was reading.
  const projectDir = stdinObj.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  // NOT A SEAT — say so, loudly, to BOTH the user and the model. A session outside a project (e.g. $HOME
  // after a reboot) must not mint a phantom board, and a stderr line nobody reads is not an explanation.
  const notSeat = nonSeatReason(projectDir);
  if (notSeat) {
    const known = knownProjects();
    const O = "\x1b[1;38;5;208m", R = "\x1b[0m";
    // #6842 — a folder of projects names its real project and the two fixes: start it in place,
    // or promote it into the dev root so the app lists it.
    const nested = /folder of projects/.test(notSeat) ? nestedProjects(projectDir) : [];
    const fix = nested.length === 1
      ? `Its project is ${basename(nested[0])}: ${O}cd ${nested[0]} && claude${R}, or promote it: ${O}mv ${nested[0]} ${join(dirname(projectDir), basename(nested[0]))}${R}`
      : nested.length > 1
        ? `It holds ${nested.map(p => basename(p)).join(", ")}: start the one you mean in place (${O}cd <that dir> && claude${R}), or promote it into ${dirname(projectDir)}`
        : `Start it from the project directory instead:  ${O}cd <project> && claude${R}`;
    const banner = `🟠 ${O}Not a Trantor seat${R} — ${projectDir} is ${notSeat}. `
      + `It is NOT on the bus: no board, no peers, no inbox. ` + fix;
    let ctx = `<trantor-not-a-seat cwd="${sanitize(projectDir)}" reason="${sanitize(notSeat)}">\n`;
    ctx += `⚠️ **This session is NOT registered on Trantor.** Its working directory `;
    ctx += `(\`${sanitize(projectDir)}\`) is ${sanitize(notSeat)} — not a project — so no seat was created for it.\n\n`;
    if (nested.length) ctx += `**Its real project:** ${sanitize(nested.map(p => basename(p)).join(", "))} (${sanitize(nested.join(", "))}). Start Claude there, or promote it into \`${sanitize(dirname(projectDir))}\` so the app lists it.\n\n`;
    ctx += `**What that means — do not work around it, and do not report the bus as broken:**\n`;
    ctx += `- You have no project board, no peers, and no inbox. \`relay_peers\` will look empty and \`relay_send\` reaches nobody.\n`;
    ctx += `- Messages other sessions address to this project are NOT lost — they are waiting on the hub for a real seat.\n`;
    ctx += `- The hubs are almost certainly healthy. "Trantor is unreachable" is the WRONG diagnosis here; the right one is "this window is in the wrong directory".\n\n`;
    ctx += `**Tell the user this, in your first reply, before doing anything else.** The fix is to close this window and start Claude from the project directory (\`cd <project> && claude\`), which is what makes it a seat. A session can also be forced onto the bus with \`RELAY_PROJECT=<project> claude\`, but only when there is a reason it cannot run from the directory itself.\n`;
    if (known.length) ctx += `\nProjects pinned on this machine: ${sanitize(known.slice(0, 24).join(", "))}${known.length > 24 ? ", …" : ""}.\n`;
    // If the operator has DECLARED seats, recovery is one command — name it rather than making
    // them remember which directory each project lives in.
    try {
      const { readSeats } = await import("../lib/seats.mjs");
      const declared = Object.keys(readSeats());
      if (declared.length) {
        ctx += `\nDeclared seats on this machine: ${sanitize(declared.slice(0, 24).join(", "))}. `;
        ctx += `\`trantor seats\` shows which are missing and \`trantor seats up\` reopens each one in its own directory.\n`;
      }
    } catch {}
    ctx += `</trantor-not-a-seat>\n`;
    process.stderr.write(`[trantor] ${notSeat} — not registering on the bus (set RELAY_PROJECT to opt in)\n`);
    process.stdout.write(emit(ctx, banner, ""));
    process.exit(0);
  }
  const memoryLine = await memoryStartLine(projectDir);
  if (memoryLine) additionalContext += `${memoryLine}\n`;
  const project = resolveProject(projectDir);
  sessionTitle = project;   // baseline — enriched with the current work item after the catch-up fetch below
  const session = process.env.RELAY_SESSION
    || (process.env.RELAY_AGENT ? `${process.env.RELAY_AGENT}:${project}` : `${hostId()}:${project}`);
  // #14750: hook subprocess env cannot reach Bash; Claude sources this file for later tools.
  if (project && process.env.TRANTOR_ORCH === project && process.env.CLAUDE_ENV_FILE) {
    const quotedSession = "'" + session.replaceAll("'", "'\\''") + "'";
    appendFileSync(process.env.CLAUDE_ENV_FILE, `\nexport TRANTOR_AGENT_IDENTITY=${quotedSession}\n`);
  }
  // relayUrl() with no project resolves from the hook process's cwd, which is not always the
  // project the session is about. Pass it, or every call below can address the wrong hub.
  // resolveHubInfo carries HOW the hub was chosen so an unpinned project can be flagged below
  // instead of silently routing to the default.
  const { url, via: hubVia } = resolveHubInfo(project);

  // Self-enrol on an enforce hub BEFORE the first read/write, as bin/crew-runner.mjs does (#6270): the
  // api.mjs helper's invite-less /enroll is refused silently. Failure lands in the banner and the model's context.
  const orchIdentity = loadIdentity(session);
  const enrolment = orchIdentity
    ? await ensureEnrolled(url, orchIdentity, project).catch((e) => ({ ok: false, reason: "error:" + String(e?.message || e).slice(0, 40) }))
    : { ok: false, reason: "no-identity" };
  if (!enrolment.ok && enrolment.reason !== "hub-unreachable") {
    const O = "\x1b[1;38;5;208m", R = "\x1b[0m";
    const line = `🟠 ${O}Not enrolled on ${url}${R} (${enrolment.reason}) — reads/writes may 401. `
      + `Fix: set an owner key (RELAY_OWNER_IDENTITY or ~/.agent-bus/config.json ownerIdentity) that can mint invites on this hub.`;
    userBanner = userBanner ? `${userBanner}\n${line}` : line;
    additionalContext += `<trantor-not-enrolled hub="${sanitize(url)}" reason="${sanitize(enrolment.reason)}">\n`;
    additionalContext += `⚠️ **This session's identity (\`${sanitize(session)}\`) is NOT enrolled on \`${sanitize(url)}\`** (reason: ${sanitize(enrolment.reason)}). `;
    additionalContext += `On an enforce hub this means board reads/writes will 401 until enrolment succeeds. This is not "the hub is down" — the hub is answering, it just does not recognize this identity yet. `;
    additionalContext += `Tell the user: the operator's owner key needs to be able to mint invites on this hub (RELAY_OWNER_IDENTITY env or \`ownerIdentity\` in ~/.agent-bus/config.json), then restart this session.\n`;
    additionalContext += `</trantor-not-enrolled>\n`;
    process.stderr.write(`[trantor] WARNING: ${session} not enrolled on ${url} (${enrolment.reason})\n`);
  }

  // register self + initial presence (no LLM turn). kind "orch" when `trantor open` badged THIS session
  // (#6075): strict match badge === project, since a badge of "1" carries no name. Absent kind is preserved by /register.
  const orchBadge = process.env.TRANTOR_ORCH || "";
  const isOrchSession = Boolean(project && orchBadge === project && !process.env.RELAY_AGENT && !process.env.TRANTOR_SEAT);
  const registerBody = { session, project, status: `active in ${project}` };
  const machine = machineLabel(readConfig());
  if (machine) registerBody.machine = machine;
  if (orchBadge === project) registerBody.kind = "orch";
  await jpost(`${url}/register`, registerBody, session).catch(() => {});

  // fetch roster of OTHER online sessions
  let peers = [], hubAnswered = false;
  try { const pr = await signedGet(`${url}/peers`, { timeoutMs: 2500, session }); hubAnswered = pr.status !== 0 && !pr.timedOut; peers = pr.json?.peers || []; } catch {}
  if (!hubAnswered && loopbackUrl(url)) {
    userBanner = userBanner ? `${userBanner}\n${HUB_DOWN_LINE}` : HUB_DOWN_LINE;
    additionalContext += `<trantor-hub-down hub="${sanitize(url)}">${HUB_DOWN_LINE}</trantor-hub-down>\n`;
  }
  const others = peers.filter(p => p.online && p.session !== session);

  process.stderr.write(`[trantor] registered as ${session} -> ${url} (via ${hubVia}, ${others.length} other live session(s))\n`);

  // UNPINNED → the hub was a FALLBACK, not a decision. This session is on the bus, but possibly not
  // the bus its crew is on: pins route the known projects to the remote hub, and anything unpinned
  // drops to the global default. Two seats that believe they are the same project then read and
  // write different stores, each looking perfectly healthy. Never let that be silent.
  if (shouldWarnUnpinned(hubVia, url, knownProjects())) {
    const known = knownProjects();
    const O = "\x1b[1;38;5;208m", R = "\x1b[0m";
    const line = `🟠 ${O}"${project}" is not pinned to a hub${R} — falling back to ${url}. `
      + `If the crew is on another hub this seat cannot see them. Pin it:  ${O}trantor hub set ${project} <url>${R}`;
    userBanner = userBanner ? `${userBanner}\n${line}` : line;
    additionalContext += `<trantor-hub-unpinned project="${sanitize(project)}" hub="${sanitize(url)}" via="${sanitize(hubVia)}">\n`;
    additionalContext += `⚠️ **The project "${sanitize(project)}" has no hub pin.** This seat fell back to \`${sanitize(url)}\` (${hubVia === "global" ? "the global default" : "the built-in local default"}), which is a guess, not a routing decision.\n`;
    additionalContext += `If the rest of the crew is pinned to a different hub, you will see an empty board and no peers while every hub is healthy — do NOT diagnose that as "Trantor is down". Confirm with \`trantor hub list\`, and pin this project with \`trantor hub set ${sanitize(project)} <url>\` so the routing is deliberate.\n`;
    if (known.length) additionalContext += `\nPinned projects: ${sanitize(known.slice(0, 24).join(", "))}${known.length > 24 ? ", …" : ""}.\n`;
    additionalContext += `</trantor-hub-unpinned>\n`;
    process.stderr.write(`[trantor] WARNING: project "${project}" is unpinned; hub ${url} chosen via ${hubVia}\n`);
  }

  if (others.length > 0) {
    additionalContext += `<trantor session="${session}" hub="${url}">\n`;
    additionalContext += `You are connected to Trantor (the cross-agent session bus) as "${session}". Other LIVE agent sessions are running right now:\n`;
    for (const p of others) additionalContext += `- ${sanitize(p.session)}\n`;
    additionalContext += `Use the relay MCP tools (relay_peers, relay_send, relay_inbox, relay_wait) to coordinate with them — hand off work, check for overlap before editing shared files, or ask another session for help. If a sibling session is touching the same project, coordinate before making conflicting changes.\n`;
    additionalContext += `</trantor>\n`;
  }

  // ── GRANTS: standing permissions the operator has APPROVED for this project, injected at boot so every
  // future seat inherits recorded decisions instead of re-asking (an approval in a DM died with its session).
  if (!isPrintSeat) try {
    const { grants = [] } = await jget(`${url}/grants?project=${encodeURIComponent(project)}`, session);
    if (grants.length) {
      additionalContext += `<trantor-grants project="${sanitize(project)}">\n`;
      additionalContext += `Standing permissions the operator has APPROVED (act within the stated bound without re-asking; everything outside it still needs a proposal):\n`;
      for (const g of grants.slice(-10)) additionalContext += `- [#${g.id}${g.key ? ` ${sanitize(g.key)}` : ""}] ${sanitize(g.scope)} — WHEN: ${sanitize(g.condition)} — NOT covered: ${sanitize(g.exclusions)}\n`;
      additionalContext += `</trantor-grants>\n`;
    }
  } catch {}

  // ── ADOPT live crews (intersession-ops S1+S2, contract #4215): steer the session toward adopting a
  // live crew rather than `trantor up`-ing over it. Detection sync + fail-silent, cleanup detached; the lib import is optional.
  let res = null;
  if (!isPrintSeat) try { res = await import("./lib/resources.mjs"); } catch {}
  let capacityLines = [];
  if (isOrchSession) {
    try {
      if (!hubAnswered) {
        capacityLines = formatCapacityUnavailable("hub unreachable");
      } else {
        const [capRes, v1Res] = await Promise.all([
          signedGet(`${url}/capacity?project=${encodeURIComponent(project)}`, { timeoutMs: 2500, session }),
          signedGet(`${url}/capacity?version=1&project=${encodeURIComponent(project)}`, { timeoutMs: 1200, session }),
        ]);
        if (!capRes.ok || !capRes.json) {
          capacityLines = formatCapacityUnavailable(capRes.reason || (capRes.status ? `HTTP ${capRes.status}` : "hub unreachable"));
        } else {
          const v1 = v1Res.ok && v1Res.json?.schemaVersion === 1 ? v1Res.json : null;
          const localNames = localMachineIds({ config: readBusConfig(), env: process.env, busDir: busDirFor() });
          capacityLines = formatCapacityInventory(capRes.json, { v1, localNames });
        }
      }
    } catch {
      capacityLines = formatCapacityUnavailable("hub unreadable");
    }
  }
  if (res || capacityLines.length > 0) {
    try {
      const __t0 = process.hrtime.bigint();
      const __elapsedMs = () => Number(process.hrtime.bigint() - __t0) / 1e6;
      // resources.mjs is optional and versioned separately: take its exports once, with no-op defaults
      const { liveRunners = () => [], listCrewRows = () => [], devServers = () => [] } = res || {};
      const runners  = safeInv(() => liveRunners(project), []);
      const rows     = safeInv(() => listCrewRows(), []);
      const projRows = (Array.isArray(rows) ? rows : []).filter(r => r && r.project === project);
      const hasLocalInventory = (Array.isArray(runners) && runners.length > 0) || projRows.length > 0;
      if (hasLocalInventory || capacityLines.length > 0) {
        let devSrv = [];
        if (hasLocalInventory) {
          if (__elapsedMs() < 120) devSrv = safeInv(() => devServers(projectDir), []);
          else process.stderr.write(`[trantor] devServers deferred to patrol (${__elapsedMs().toFixed(0)}ms elapsed, <300ms budget)\n`);
        }
        const seats = (Array.isArray(runners) ? runners : [])
          .map(r => `${sanitize(r.agent || "?")}(${r.pid || "?"})`).filter(Boolean).join(", ");
        const devs = (Array.isArray(devSrv) ? devSrv : [])
          .map(d => `${sanitize(String(d.cmd || "dev").trim().split(/\s+/)[0] || "dev")}(${d.pid || "?"})`).join(", ");
        const adopt = [];
        if (Array.isArray(runners) && runners.length > 0) {
          adopt.push(`A LIVE crew for "${sanitize(project)}" is already running (seats: ${seats}).`);
          adopt.push(`ADOPT it: read \`relay_board\`, announce yourself to the seats over the bus, and continue their in-flight work.`);
          adopt.push(`Do NOT run \`trantor up\` over healthy seats — replace-in-place kills their context.`);
          if (devs) adopt.push(`Dev servers already up: ${devs} (report only — leave them running).`);
          adopt.push(`Provably-dead tracking rows are being cleaned up in the background.`);
        } else if (projRows.length > 0) {
          adopt.push(`No live crew for "${sanitize(project)}", but ${projRows.length} stale tracking row(s) exist from a prior session.`);
          adopt.push(`Background cleanup is verifying them and dropping only the provably-dead (no live process AND no heartbeat AND no owning session).`);
          if (devs) adopt.push(`Dev servers up: ${devs} (report only).`);
        } else {
          adopt.push(`No live crew for "${sanitize(project)}".`);
        }
        if (capacityLines.length > 0) adopt.push(...capacityLines.map(sanitize));
        additionalContext += `<trantor-resources>\n${adopt.join("\n")}\n</trantor-resources>\n`;
        process.stderr.write(`[trantor] crew inventory: ${runners.length} live, ${projRows.length} stale row(s) for ${project}\n`);
      }
    } catch {}
    if (res) {
      // Fire-and-forget dead-row cleanup — detached + unref'd + stdio ignored, NEVER awaited. We call
      // cleanDead(project) by name through the #4214 lib; a missing/half-landed lib → child exits
      // silently. This is the ONLY mutation and it drops dead tracking rows, nothing live.
      try {
        const modPath = join(dirname(fileURLToPath(import.meta.url)), "lib", "resources.mjs");
        const kid = spawn(process.execPath, ["--input-type=module", "-e",
          `import(${JSON.stringify(modPath)}).then(m=>{try{if(typeof m.cleanDead==="function")m.cleanDead(${JSON.stringify(project)})}catch{}}).catch(()=>{})`
        ], { detached: true, stdio: "ignore", env: { ...process.env, RELAY_PROJECT: project } });
        kid.unref();
      } catch {}
    }
  }

  // Claude Code hands a resume its staleness and re-cache estimate: one line so the model and the
  // operator can pick resume vs fresh. Nothing when the fields are absent.
  const staleLine = staleResumeLine(stdinObj);
  if (staleLine) {
    additionalContext += `<trantor-resume-staleness>${sanitize(staleLine)}</trantor-resume-staleness>\n`;
    process.stderr.write(`[trantor] ${staleLine}\n`);
  }

  // CATCH-UP: a project is a DURABLE, continuous lane — not a session. Before doing
  // anything, this session reconciles with the living board: what's been built, what's
  // in flight, what's queued, plus the latest commits. So a fresh window resumes the
  // SAME project where it stands instead of starting blind. Cheap + LLM-free.
  if (!isPrintSeat) try {
    const cu = await jget(`${url}/catchup?project=${encodeURIComponent(project)}`, session).catch(() => null);
    if (isOrchSession && cu?.staleTesting?.length) {
      const waiting = cu.staleTesting.map(card => `#${card.id} (${card.age})`).join(", ");
      additionalContext += `Testing cards waiting for your closeout — ${sanitize(waiting)}\n`;
    }
    sessionTitle = sessionTitleFrom(project, cu);   // Non-seat sessions keep the board-derived picker title on every source.
    // #11853: only a FRESH start pays for the full board dump. A resumed session still carries the copy
    // it got at startup and a compacted one carries the summary, so each `claude -c` was welding another
    // 2-4K-token board snapshot into the transcript for good. Empty/unknown source fails open to the
    // full block (a launcher that omits it is starting fresh); the pointer keeps the model staleness-honest.
    const freshStart = !source || source === "startup" || source === "clear";   // /clear empties the context, so it needs the board too
    let gitlog = "";
    if (freshStart) {
      try { gitlog = execSync(`git -C ${JSON.stringify(projectDir)} log --oneline -5 2>/dev/null`, { encoding: "utf8", timeout: 2500 }).trim(); } catch {}
    }
    if (!freshStart && cu && cu.total > 0) {
      additionalContext += `<trantor-board-pointer project="${sanitize(project)}" source="${sanitize(source)}">Board may have moved since this session last ran — one \`relay_board\` call gets the current board before you act on remembered cards.</trantor-board-pointer>\n`;
      process.stderr.write(`[trantor] ${source}: board pointer only for ${project} — full catch-up skipped (#11853)\n`);
    } else if (freshStart && ((cu && cu.total > 0) || gitlog)) {
      const line = (arr) => (arr || []).map(t => `#${t.id} ${String(t.title).slice(0, 72)}${t.assignee ? ` @${t.assignee}` : ""}`).join("\n  ");
      additionalContext += `<trantor-project-state project="${sanitize(project)}">\n`;
      additionalContext += `📋 **Catching up on the continuous "${sanitize(project)}" board** (this project's living record across all sessions — read it before starting; don't duplicate done work).\n`;
      if (cu && cu.brief) additionalContext += `\n**Brief:** ${sanitize(cu.brief)}\n`;
      if (cu && cu.total > 0) {
        const c = cu.counts;
        additionalContext += `\n**Cards:** ${cu.total} total — ${c.done} done · ${c.doing} doing · ${c.testing} testing · ${c.todo} todo · ${c.failed} failed · ${c.blocked} blocked.\n`;
        if (cu.doing?.length)   additionalContext += `\n_In progress:_\n  ${sanitize(line(cu.doing))}\n`;
        if (cu.testing?.length) additionalContext += `\n_In testing:_\n  ${sanitize(line(cu.testing))}\n`;
        if (cu.failed?.length)  additionalContext += `\n_Failed (needs attention):_\n  ${sanitize(line(cu.failed))}\n`;
        if (cu.blocked?.length) additionalContext += `\n_Blocked:_\n  ${sanitize(line(cu.blocked))}\n`;
        if (cu.todo?.length)    additionalContext += `\n_Queued (todo):_\n  ${sanitize(line(cu.todo))}\n`;
        if (cu.recentDone?.length) additionalContext += `\n_Recently done:_\n  ${sanitize(line(cu.recentDone))}\n`;
        // Intelligent-cleanup nudge: if the board has a pile of in-flight/stale cards, some are probably
        // already shipped (a stuck card ≠ unfinished work). Point the session at `trantor reconcile`, which
        // judges each stuck card against git + memory (cheap model) and closes what's done — so no session
        // burns tokens re-doing finished work — and stales what's truly abandoned.
        const stuck = (c.doing || 0) + (c.testing || 0) + (c.stale || 0);
        if (stuck >= 4 || (c.stale || 0) > 0) additionalContext += `\n🧠 **${stuck} card(s) look stuck** (doing/testing/stale). Some may already be shipped. Run \`trantor reconcile\` — it checks git + memory (cheap model), closes anything already done so you don't re-do it, and stales what's abandoned. Preview first; \`--yes\` applies.\n`;
      }
      if (gitlog) additionalContext += `\n**Recent commits:**\n\`\`\`\n${sanitize(gitlog)}\n\`\`\`\n`;
      additionalContext += `\nFor a synthesized "where are we" narrative on demand, run \`trantor catchup\`.\n`;
      additionalContext += `</trantor-project-state>\n`;
      process.stderr.write(`[trantor] injected project-state catch-up for ${project} (${cu?.total || 0} cards)\n`);
    }
  } catch {}

  // THE ORCHESTRATOR ROLE: a session opened by `trantor open` carries TRANTOR_ORCH=<project> and gets the
  // doctrine at boot. #6226: it also carries the target-project dispatch rule (confirm badge + cwd first).
  try {
    if (project && (process.env.TRANTOR_ORCH || "") === project) {
      additionalContext += `<trantor-orchestrator-role project="${sanitize(project)}">\n` +
        `🎛️ **You are this project's ORCHESTRATOR — a project manager, not a coder**.\n` +
        `- Building goes to the CREW: invoke the trantor:crew skill (Advisor → \`trantor up\` seats → contracts over the bus), or relay_scrooge for grunt one-shots.\n` +
        `- Spend your own tokens on design, contracts, supervision, integration and VERIFICATION — run the seats' tests yourself; bounce hollow dones.\n` +
        `- Write code yourself ONLY for small one-head seam work that needs this session's full context — and say so when you do.\n` +
        `- Check relay_inbox and the board before asking the operator anything a peer may already have answered.\n` +
        `- Dispatch rule: the target project is confirmed from the session's badge and cwd before any relay_send, relay_task_add or \`trantor up\` — an ambiguous instruction is not a project name; and a session asking the operator a question never triggers a wake (its messages batch until the answer).\n` +
        `</trantor-orchestrator-role>\n`;
      if (wantsBuildDoctrine(readBusConfig())) additionalContext += buildDoctrineShortForm();
      // #14678: the shared dispatch brief, open regressions first; Codex gets the same text via connect.
      const { sessionBrief } = await import("../lib/dispatcher/preflight.mjs");
      additionalContext += `<trantor-dispatch-brief project="${sanitize(project)}">\n${sanitize(sessionBrief({ busDir: busDirFor() }))}\n</trantor-dispatch-brief>\n`;
      process.stderr.write(`[trantor] injected orchestrator-role doctrine for ${project}\n`);
    }
  } catch {}

  // Update available? An in-terminal `systemMessage` line the USER sees (a desktop popup misattributes to
  // Script Editor; opt-in via config.updateDesktopNotify). Throttled, fail-silent; TRANTOR_NO_UPDATE_CHECK disables.
  try {
    const upd = await updateAvailable();
    if (upd.available) {
      if (readConfig().updateDesktopNotify === true) maybeNotifyDesktop(upd);   // opt-in only
      // Bold-orange ANSI so it's not lost in Claude Code's dim systemMessage styling; a leading
      // 🟠 emoji anchor keeps it visibly colored even on a terminal that ignores the ANSI (so it
      // can never silently fall back to low-contrast gray). \x1b[1;38;5;208m = bold orange, \x1b[0m resets.
      const O = "\x1b[1;38;5;208m", R = "\x1b[0m";
      userBanner = `🟠 ${O}Trantor update available: ${upd.installed} → ${upd.latest}${R}  ·  update with:  ${O}claude plugin update trantor@trantor${R}`;
      additionalContext += `<trantor-update installed="${sanitize(upd.installed)}" latest="${sanitize(upd.latest)}">\n`;
      additionalContext += `⬆️ **A newer Trantor is available — ${sanitize(upd.installed)} → ${sanitize(upd.latest)}.** Tell the user, and offer the update: \`claude plugin update trantor@trantor\` (plugin) + \`npm i -g trantor@${sanitize(upd.latest)}\` (CLI), then restart to apply.\n`;
      additionalContext += `</trantor-update>\n`;
      process.stderr.write(`[trantor] update available: ${upd.installed} -> ${upd.latest}\n`);
    }
  } catch {}

  // Provider credit low? The session env has the keys (the hub doesn't), so check + push the snapshot
  // here and warn in-terminal so you refill BEFORE a build stalls. Throttled (3h TTL) + 4s-capped +
  // fail-silent — most starts do zero network. Disable: TRANTOR_NO_BALANCE_CHECK=1.
  try {
    const bal = await maybeCheckBalances();
    if (bal.low && bal.low.length) {
      const O = "\x1b[1;38;5;208m", R = "\x1b[0m";
      const line = `🟠 ${O}Provider credit low — refill soon:${R} ${bal.low.map(l => l.line).join("  ·  ")}  ·  check:  ${O}trantor balances${R}`;
      userBanner = userBanner ? `${userBanner}\n${line}` : line;
      additionalContext += `<trantor-balance-low>\n⚠️ ${bal.low.length} provider(s) low on prepaid credit: ${sanitize(bal.low.map(l => l.line).join("; "))}. Tell the user to refill before relying on those providers for a build.\n</trantor-balance-low>\n`;
      process.stderr.write(`[trantor] low balance: ${bal.low.map(l => l.label).join(", ")}\n`);
    }
  } catch {}

  // Inbox ledger: stamp session start and seed the cursor NOW, the moment that defines "backlog" (#7282).
  // Compaction keeps the session_id, so an existing ledger is left alone. Written before any network I/O.
  if (stdinObj.session_id && source !== "compact") {
    try {
      const paths = ledgerPaths(session, String(stdinObj.session_id));
      const startTs = ensureStart(paths);   // the stamp costs nothing and must land even when the hub is down
      if (hubAnswered && !existsSync(paths.cursorFile)) {
        const seed = await signedGet(`/inbox?session=${encodeURIComponent(session)}&since=0&peek=1`, { timeoutMs: 3000, session, instance: String(stdinObj.session_id), project });
        if (seed.ok) {
          const sessionSaved = readCursor(ledgerPaths(session, ""));
          const cursor = Math.max(anchorCursor(seed.json?.messages, startTs), Number(seed.json?.deliveredUpTo) || 0, sessionSaved);
          writeCursor(paths, cursor);
          if (cursor > 0) {
            // claim the pre-start backlog on the hub too, so it never escalates as undelivered
            await signedPost("/delivered", { session, upTo: cursor }, { timeoutMs: 1500, session, instance: String(stdinObj.session_id), project }).catch(() => {});
          }
        }
      }
    } catch {}
  }

  // Pending handoff? Take over with this fresh window; a compaction start shows it without claiming.
  // A handoff written by the recorded orchestrator thread is HELD for the orchestrator pane (TRANTOR_ORCH)
  // for a window that LAPSES (default 30m); any other handoff keeps first-fresh-session-wins.
  const isCompact = source === "compact";
  // A RESUMED session must never claim a handoff: it already carries its history, so the takeover banner
  // would land in the same maxed-out context and look right while the window never reset.
  const isResume = source === "resume";
  // A print-mode one-shot (`claude -p`) is never the successor either (#11577): SessionStart fires
  // for it with source "startup" — the hook INPUT is indistinguishable from a human start — but
  // the CLI marks the hook ENV (CLAUDE_CODE_ENTRYPOINT=sdk-cli; interactive "cli", SDKs sdk-*).
  // Unguarded, it claimed the waiting handoff and superseded the live orchestrator.
  const orchEnv = process.env.TRANTOR_ORCH || "";
  const isOrchPane = !!orchEnv && (orchEnv === "1" || orchEnv === project);   // project-matched: a child claude in another dir must not inherit the badge
  await reportRestoredHerdrSession({ source, project, sessionId: String(stdinObj.session_id || ""),
    transcriptPath: String(stdinObj.transcript_path || ""), isOrchPane, isPrintRun });
  const orchSid = readOrchSession(project);
  const holdMs = Number(process.env.TRANTOR_ORCH_HOLD_MS || 30 * 60 * 1000);
  const peek = loadPendingHandoff(basename(projectDir), { claim: false });
  const orchOrigin = !!(peek && orchSid && peek.session_id && peek.session_id === orchSid);
  const ageMs = peek ? Date.now() - (Number(peek.stamp) || 0) * 1000 : 0;
  const held = orchOrigin && !isOrchPane && !isCompact && ageMs < holdMs;
  const handoff = !peek || isPrintRun ? null
    : (isCompact || held || isResume) ? peek
    : loadPendingHandoff(basename(projectDir), {
        claim: true,
        freshSession: { session_id: stdinObj.session_id || "", transcript_path: stdinObj.transcript_path || "" },
      });
  const claimed = !!handoff && !isCompact && !held && !isResume;
  // The handoff banner never rides a one-shot either: it is not the successor and nobody asked it
  // to recap, so a print start with a pending handoff gets one quiet stderr line and nothing else.
  if (isPrintRun && peek && !isCompact) {
    process.stderr.write(`[trantor] pending handoff ${peek.id} NOT claimed — print-mode one-shot (claude -p) is never the successor\n`);
  }
  // Follow the thread: claiming the orchestrator's baton makes THIS session the orchestrator
  // thread, so the map `trantor open` resumes and the app's chat reads moves with it. The pane
  // also records itself on every fresh start — that keeps the map honest even if a future
  // claude forks the session id on resume.
  const orchMetadata = { agent: "claude" };
  if (stdinObj.transcript_path) orchMetadata.transcriptPath = String(stdinObj.transcript_path);
  if (claimed && orchOrigin && stdinObj.session_id) writeOrchSession(project, String(stdinObj.session_id), "sessionstart-claim", orchMetadata);
  if (isOrchPane && !isCompact && !isPrintRun && stdinObj.session_id) writeOrchSession(project, String(stdinObj.session_id), "orch-pane-start", orchMetadata);
  if (handoff && held) {
    process.stderr.write(`[trantor] pending handoff ${handoff.id} HELD for the orch pane (${Math.round(ageMs / 60000)}m old)\n`);
    const mins = Math.max(1, Math.round((holdMs - ageMs) / 60000));
    additionalContext += `<trantor-handoff-held id="${sanitize(handoff.id)}" from="${sanitize(handoff.machine)}">\n`;
    additionalContext += `🔒 A handoff from this project's ORCHESTRATOR thread is pending, and it is being HELD for the Trantor orchestrator pane (\`trantor open\` claims it on start). This session did NOT claim it and does not have its content — do not act as the successor. If the user wants THIS session to take over instead: \`trantor adopt\`, then restart this session. Unclaimed, the hold lapses in ~${mins} minute(s) and the handoff becomes first-come.\n`;
    additionalContext += `</trantor-handoff-held>\n`;
  } else if (handoff && isResume) {
    // No takeover banner here — injecting it into a resumed session is exactly the failure this
    // guard exists for: the recap reads like a clean handoff while the context never reset.
    process.stderr.write(`[trantor] pending handoff ${handoff.id} NOT claimed — this session was RESUMED, not started fresh\n`);
    additionalContext += `<trantor-handoff-unclaimed id="${sanitize(handoff.id)}" reason="resumed-session">\n`;
    additionalContext += `⚠️ An unclaimed handoff (${sanitize(handoff.id)}) is waiting for this project, but THIS session was RESUMED (\`--resume\`) — it already carries its own history and is NOT the successor. Do not act on the handoff. Tell the user plainly: a fresh session must claim it — \`trantor open\` starts one. If they want THIS resumed session to continue instead, they can ignore the handoff or clear it.\n`;
    additionalContext += `</trantor-handoff-unclaimed>\n`;
  } else if (handoff) {
    process.stderr.write(`[trantor] ${isCompact ? "showing (not claiming, compact)" : "loaded"} pending handoff ${handoff.id}\n`);
    // Baton claimed → supersede every OTHER instance of this durable identity (instance-keys
    // contract). The dying twin's next /inbox or /poll answer tells its model to stand down —
    // the hub-enforced end of the twin message race. Best-effort; compact shows don't claim.
    if (claimed && stdinObj.session_id) {
      await jpost(`${url}/instance/supersede`, { name: session, exceptInstanceId: String(stdinObj.session_id),
        exceptInstanceIds: sameSessionInstances(session) }, session).catch(() => {});
    }
    let handoffCtx = "";
    handoffCtx += `<trantor-handoff id="${sanitize(handoff.id)}" from="${sanitize(handoff.machine)}" trigger="${sanitize(handoff.trigger)}" mode="${sanitize(handoff.mode === "unattended" ? "unattended" : "attended")}">\n`;
    // #5645 mandate pinning: the successor's orders ride rec.mode (#5644's long-run switch flips it).
    // attended (default) = recap-then-WAIT; unattended = recap-then-RESUME — the handoff's OPEN
    // THREADS are the work order ("handoffs must never be a break").
    if (handoff.mode === "unattended") {
      handoffCtx += `🔄 **You are taking over from a prior session that hit its context limit, in UNATTENDED (long-run) mode.** This is a fresh full window. Resume the work below — the prior session's summary, git state, and a pointer to its full transcript (searchable) follow. Continue from "OPEN THREADS & NEXT STEPS"; do not restart from scratch.\n\n**READ BEFORE YOU BUILD (#8162).** This summary is a POINTER to the project's context, not a replacement for it. Open every file this handoff names as read-first — its memory notes, current-state file, and any files the handoff names — BEFORE you touch code. Reading is not waiting, and it is not optional: three days running, successors recapped from this summary alone and went straight to code, burning a fifth of a context window rediscovering what was already written down. The ledger now checks which files you opened, not whether you replied.\n\nThen recap the task, state, and next step in at most 3 sentences, then RESUME the open threads — they are your work order. Do NOT wait for the user; keep building. Keep replies short: no status tables, no headers, no walls of text.\n\n`;
    } else {
      handoffCtx += `🔄 **You are taking over from a prior session that hit its context limit.** This is a fresh full window. Resume the work below — the prior session's summary, git state, and a pointer to its full transcript (searchable) follow. Continue from "OPEN THREADS & NEXT STEPS"; do not restart from scratch.\n\n**READ BEFORE YOU ANSWER (#8162).** This summary is a POINTER to the project's context, not a replacement for it. Open every file this handoff names as read-first — its memory notes, current-state file, and any files the handoff names — before you recap. A 3-sentence recap is producible from this summary alone, which is exactly how three days of takeovers went straight to code without opening anything. The ledger now checks which files you opened, not whether you replied.\n\nThen recap the task, state, and next step in at most 3 sentences, then wait. Keep replies short: no status tables, no headers, no walls of text unless the user explicitly asks for detail.\n\n`;
    }
    const transcriptPath = sanitize(handoff.transcript_path || "").replace(/[\r\n]+/g, " ").trim();
    if (transcriptPath) {
      handoffCtx += `Previous transcript: ${transcriptPath} (grep it for detail the summary left out)\n\n`;
    }
    // Verification gates FIRST — these are structured "must verify before shipping" claims the prior
    // session couldn't independently prove. They go above the summary on purpose: a safety-critical
    // check must not be skimmed past (the lesson of the lost "verify Gail coefficients" intent).
    if (Array.isArray(handoff.verifyGates) && handoff.verifyGates.length) {
      handoffCtx += `## ⚠️ UNVERIFIED — verify before shipping (${handoff.verifyGates.length})\n`;
      handoffCtx += `The prior session flagged these as NOT independently verified. Do NOT commit or ship the related work until each is verified (or explicitly waived WITH the user) — passing the author's own tests is not verification. Resolve via the \`relay_verify_gate\` tool (action "resolve") once checked.\n`;
      for (const g of handoff.verifyGates) {
        handoffCtx += `- **#${sanitize(String(g.id))}: ${sanitize(g.claim)}**${g.why ? ` — ${sanitize(g.why)}` : ""}`;
        if (g.howToVerify) handoffCtx += `\n    how to verify: ${sanitize(g.howToVerify)}`;
        handoffCtx += `\n`;
      }
      handoffCtx += `\n`;
    }
    // The structured working state (TDD §4.5), AFTER the recap instruction and above the prose: it
    // is bounded by the schema's own caps, so unlike the summary it cannot have lost a member to an
    // elision (#6528). A record without one — every handoff until the flag is on — renders nothing
    // and the successor sees exactly today's prose handoff.
    const stateBlock = renderStateBlock(handoff.state);
    if (stateBlock) {
      handoffCtx += `## Working state (structured, card #${sanitize(String(handoff.state.card || 0))}${stateTurnLabel(handoff.state)})\n`;
      handoffCtx += `${sanitize(stateBlock)}\n\n`;
    }
    handoffCtx += handoffFactsBlock(handoff, claimed, sanitize);
    handoffCtx += `## Handoff summary\n${sanitize(capHandoffSummary(handoff))}\n`;
    if (handoff.gitStatus) handoffCtx += `\n## Git working-tree at handoff\n\`\`\`\n${sanitize(handoff.gitStatus)}\n\`\`\`\n`;
    // Sub-agent manifest: LIVE-primary, snapshot-as-fallback. The prior session may have had
    // sub-agents (Agent/Task, Workflow) building things you can't see in its narrative — and a
    // kill can corrupt an agent's finished file on disk. Direct the successor to re-derive LIVE
    // (reconciles against current disk) and trust that over the baked snapshot.
    if (handoff.subagents && handoff.subagents.counts && handoff.subagents.counts.total) {
      const sa = handoff.subagents;
      handoffCtx += `\n## Sub-agents the prior session ran (${sa.counts.total}: ${sa.counts.completed} completed, ${sa.counts.inFlight} in-flight at handoff)\n`;
      handoffCtx += `**Before continuing, get the LIVE manifest** — run \`trantor agents ${sanitize(handoff.session_id)}\` (or \`trantor agents\` from this project). It re-derives from CURRENT disk, flagging any file an agent finished that was later clobbered — do NOT assume "nothing survived"; recover from the agent's transcript. Trust the live command over the snapshot below.\n`;
      if (sa.counts.suspectFiles) handoffCtx += `⚠️ ${sa.counts.suspectFiles} file(s) an agent wrote looked CLOBBERED at handoff time — verify with the live command and recover.\n`;
      handoffCtx += `\n\`\`\`\n${sanitize(formatSubagentManifest(sa, { heading: false }))}\n\`\`\`\n`;
    }
    if (transcriptPath) handoffCtx += `\n_Full prior transcript: ${transcriptPath}_\n`;
    handoffCtx += `</trantor-handoff>\n`;
    const capped = capHandoffBlock(handoffCtx, handoff);
    handoffChars = { raw: handoffCtx.length, injected: capped.length };
    additionalContext += capped;
  }
  // #15450: the standing rules ride LAST, after any handoff, so they are the freshest thing in the
  // context on every start, compaction included; the prompt counter restarts from here.
  if (wantsStandingRules(project)) {
    additionalContext += standingRulesBlock(project);
    if (stdinObj.session_id) try { writeCounter(busDirFor(), String(stdinObj.session_id), 0); } catch {}
  }
  process.stderr.write(`[trantor] start context ${additionalContext.length} chars (source ${source || "unknown"}; handoff ${handoffChars.raw}→${handoffChars.injected})\n`);
} catch (err) {
  process.stderr.write(`[trantor] sessionstart error: ${err?.message || err}\n`);
}

// Hook protocol: emit additionalContext (model-facing) via stdout JSON, plus an optional
// `systemMessage` (USER-facing — rendered as a line in the terminal, our update indicator).
// Self-validate so we never emit something Claude Code can't parse — fall back to sanitized, then {}.
function emit(ctx, sysMsg, title) {
  const obj = {};
  if (ctx) obj.hookSpecificOutput = { hookEventName: "SessionStart", additionalContext: ctx };
  if (title) (obj.hookSpecificOutput ||= { hookEventName: "SessionStart" }).sessionTitle = title;
  if (sysMsg) obj.systemMessage = sysMsg;
  const out = JSON.stringify(obj);
  try { JSON.parse(out); return out; } catch { /* fall through */ }
  try {
    const safe = {};
    if (ctx) safe.hookSpecificOutput = { hookEventName: "SessionStart", additionalContext: sanitize(ctx) };
    if (title) (safe.hookSpecificOutput ||= { hookEventName: "SessionStart" }).sessionTitle = sanitize(title);
    if (sysMsg) safe.systemMessage = sanitize(sysMsg);
    return JSON.stringify(safe);
  } catch { return "{}"; }
}
// Set the session title unless the user already named it explicitly (--name / rename).
process.stdout.write(emit(additionalContext, userBanner, userTitle ? "" : sessionTitle));
process.exit(0);
