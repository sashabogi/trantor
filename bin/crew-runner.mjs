#!/usr/bin/env node
import { BUDGET_PREFIX, BUS_MESSAGE, BUS_MESSAGES } from '../lib/crew-preamble.mjs';
import { restorePark, nextPark, quotaCheckDue, resetByBalance, reviewQuotaPark, parkDescription, parkReceipt, recordParkReceipt, shortBrake, brakeText } from "../lib/runner-park.mjs";
import { chooseQuotaContinuation, loadQuotaCapabilities } from "../lib/quota-continuation.mjs";
import { mayAct } from "../lib/autonomy.mjs";
import { aggregateFitness } from "../lib/fitness.mjs";
import { runCrewCommand } from "./crew/continue.mjs";
import { reviveCommand, restartRetryAt } from "../lib/seat-revival.mjs";
// trantor crew runner — keeps a crew agent alive without burning tokens: it long-polls the bus
// (zero tokens) and resumes the CLI with each message. Usage: node crew-runner.mjs <agent> [dir]
import { resolveKeys, parseEnvFile } from "../lib/provider-keys.mjs";
import { CREW_ADAPTER_VERSION } from "../lib/dispatcher/harness/contract.mjs";
import { runnerAccountIdentity } from "../lib/dispatcher/accounts.mjs";
import { selectGeminiDriver, AGY_SEAT_COMMANDS } from "../lib/agy-cli.mjs";
import { agyTurn } from "../lib/seat-drivers/agy.mjs";
import { execSync, spawnSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, unlinkSync, existsSync, appendFileSync, mkdirSync, realpathSync, rmSync, renameSync } from "node:fs";
import { join, basename } from "node:path";
import { homedir } from "node:os";
import { resolveProject, resolveHub, withEnvFiles, hostId, projectCommitAuthor } from "../lib/project.mjs";
import { cleanFinishedSeat, cardOverForSeat, startSeatOutputRound } from "../lib/seat-output-cleanup.mjs";
import { finishCardSimulators } from "../lib/disk-sims.mjs";
import { machineLabel } from "../lib/machine-label.mjs";
import { healthPayload, defaultOs, HEALTH_BEAT_MS } from "../lib/machine-health.mjs";
import { resolveSecrets, shadowEnv, withSecretExports } from "../lib/secrets.mjs";
import { seatBuildCacheEnv } from "../lib/seat-cache.mjs";
import { runnerPersona } from "../lib/persona.mjs";
import { loadOrCreate } from "../lib/identity.mjs";
import { signedHeaders } from "../lib/signed-fetch.mjs";
import { definiteEnrollmentRefusal, ensureEnrolled } from "../lib/enroll.mjs";
import { redactKeys } from "../lib/redact.mjs";
import { goneText, watchOutput } from "../lib/runner-output.mjs";
import { readTurnState, writeTurnState } from "../lib/turnstate.mjs";
import { NON_RUNNABLE_CARD_STATUSES, TURNLESS_AFTER_MS, stampWakeDelivery, turnlessContract } from "../lib/seat-liveness.mjs";
import { completeTurnRow, isTurnRow, shipTurnRows } from "../lib/telemetry-ship.mjs";
import { mergedNote, startedFrom } from "../lib/seat-base.mjs";
import { alignSeatWorktree, applySeatCommitAuthor, applyWorktreeDeclaration, ensureSeatWorktree, installSeatDeps, provisioningLines, readWorktreeDeclaration } from "../lib/seat-worktree.mjs";
import {
  classifyFailure, cleanExitFailure, verdictFor, substantiveOutput, stallVerdict, cutSignalFor,
  usageSaysNoWork, zeroUsageVerdict, noDeliveryVerdict, silentVerdict, modelAccessDenied, permissionTool,
  readPromptText, stripPromptEcho, quotaEvidence,
} from "../lib/classify-failure.mjs";
import { createRefusals, signedOut } from "../lib/refused-turn.mjs";
import { capWake, capBcast, composePrompt, nextWakes, contractBase, cardContractBase, baseLine, contractVariant, seatContract, seatRules, LEAN_CONTRACT_ENV } from "./crew-payload.mjs";
import {
  cardRefs, servedContractCard, parseTurnTokens, parseResetAt, reasonWithBalances, queuedWording, turnDelivered, leftBehind, budgetPause, PARKING_REASONS,
  senderProjectOf, isLinkedProject, stateSkipReason, isMessageCardTitle, OPEN_CARD_STATUSES,
  ownCardForInstance, contractedCardIds,
  shouldAlignForContract, hasContractText, quoteOrder, owesReadContract,
  CUT_CHAIN_PARK_MIN, cutChainEvidence, isBoundedPark, askDuringTurn, askedVerdict,
  SEAT_TIMEOUTS_ENV, seatTimeouts, turnClocks,
} from "../lib/turn-policy.mjs";
import { snapshotBeforeCut } from "./cut-snapshot.mjs";
import { createSeatChecks, owedRows } from "../lib/seat-checks/loop.mjs";
import { CHECKS_KIND, doneText } from "../lib/seat-checks/decide.mjs";
import { ocTurnUsage, ocSessionId, kimiTurnUsage, dshTurnUsage, codexTurnUsage, claudeTurnUsage, usageTotal, processedInput, codexStepInput, kimiStepInput, claudeStepInput, codexTurnModel, kimiTurnModel, claudeTurnModel, kimiTurnError } from "../lib/turn-usage.mjs";
import { effortName, isInfraFailure, providerForModel } from "../lib/fitness.mjs";
import { capConfig, capDecision, capHandoffPrompt, capPointerLine, capExhaustedNote } from "../lib/context-cap.mjs";
import { ocCompactionContent, ocCompactionLogLine, opencodeSeatProfileEnv, readOpencodeUserConfig, seatMcpOverlay, seatPermissionOverlay, seatConfigContent } from "../lib/seat-compaction.mjs";
import { runSeatTurnSync, seatMemoryPlan } from "../lib/seat-memory.mjs";
import { keptAtTurnEnd, markedEnv, stopTreeSync } from "../lib/process-tree.mjs";
import { seatSignalPrefix } from "../lib/seat-signal-guard.mjs";
import { providerMismatch } from "../lib/seat-provider.mjs";
import { burnCeiling, afterTurn, burnVerdict, budgetRelease, budgetHeldNotice, budgetHeldStatus, heldNoticeKey, cardMovedSince } from "../lib/burn-guard.mjs";
import { saveWip } from "../lib/wip-save.mjs";
import { stallCause } from "../lib/stall-cause.mjs";
import { listContainers, newContainers, recordContainers, statePathFor as dockerStatePathFor, sweep as dockerSweep } from "../lib/docker-janitor.mjs";
import {
  auditDutyNudges, claimDutyNudges, claudeTranscriptDir, dutyEscalations, dutyNudgeDirective,
  observedDutyNudgeIds, requeueMissingWakeMessages, releaseDutyNudgeClaims, shedExpiredHubAlerts,
} from "../lib/duty-nudges.mjs";
import { reserveNudgeIds, releaseNudgeIds } from "../lib/nudge-ledger.mjs";
import { dutyRecipientResolver } from "../lib/duty-recipient.mjs";
import { cliEffortFlag, contextWindow, effortForTurn } from "../lib/model-catalog.mjs";
import {
  BREAKER_WINDOW, STATE_ENV, TURN_RESULT_SCHEMA,
  breakerVerdict, describeTurn, hasJsonSchemaFlag, parseEnvelope, renderCardTail, runStep,
} from "../lib/state/driver.mjs";
import { costLine } from "../lib/state/cost.mjs";
import { resolveStateFlags, stateFeatureOn, defaultFlagsFile } from "../lib/state/flags.mjs";
import { seatRetirementPolicy, seatRetirementReason, pruneDeadSeatRows, retireIdleSeat, closeRetiredPane } from "../lib/seat-retirement.mjs";
import { createWorktreeStatusReporter } from "../lib/worktree-status.mjs";
import { createUnmergedReporter } from "../lib/unmerged.mjs";

import { awaitSwapRelease } from "./crew/stage.mjs";
import { installedVersion, newerVersion } from "../lib/release-restart.mjs";
import { NewerSeatState, openSeatState } from "../lib/seat-state.mjs";
import { finishedSince, firstPosition } from "../lib/seat-catchup.mjs";
import { HubRefusal } from "../lib/hub-refusal.mjs";
import { ledgerPaths, renderedBefore, lastModelOutputAt } from "../hooks/lib/inbox-ledger.mjs";
import { RESUME_MARK, releaseStateFrom, saveForRelease } from "../lib/seat-resume.mjs";
import { startLine } from "../lib/seat-wait.mjs";
import { createOutbox } from "../lib/outbox.mjs";
import { OWED_TTL_MS, cancelledOwedIds, isCancel, owedDropNote, pruneOwedWake } from "../lib/owed-queue.mjs";
import { CardHolds, lastingRefusal } from "../lib/card-holds.mjs";
import { contractSender, resolveOrchestratorTarget } from "../lib/orchestrator-target.mjs";
import { codexRelayFlags, codexSeatProfileFlags } from "./crew/codex-relay.mjs";
import { claudeSeatProfileFlags } from "./crew/claude-profile.mjs";
import { codexSessionId, geminiSessionId, herdrReportArgs, runnerResumeArgv } from "../lib/herdr-integration.mjs";

const RUNNER_ARGV = process.argv.slice(2);
const runnerOption = (name, fallback = "") => {
  const at = RUNNER_ARGV.indexOf(`--${name}`);
  return at >= 0 ? (RUNNER_ARGV[at + 1] || fallback) : fallback;
};

const passedState = process.env.CREW_RELEASE_STATE ? JSON.parse(process.env.CREW_RELEASE_STATE) : null;
delete process.env.CREW_RELEASE_STATE;
const bootVersion = installedVersion();
if (!passedState) await awaitSwapRelease();
const AGENT = process.env.CREW_SWAP_AGENT || process.env.CREW_AGENT || runnerOption("agent") || RUNNER_ARGV[0];
const PERSONA = runnerPersona({ ...process.env, CREW_PERSONA: process.env.CREW_PERSONA || runnerOption("persona") }, AGENT);
// Load before resolving project/worktree/data paths: the seat may select another CLI data home.
const SEAT_ENV_FILE = join(homedir(), ".agent-bus", "seat-env", `${PERSONA}.env`);
Object.assign(process.env, parseEnvFile(SEAT_ENV_FILE));
const DIR = RUNNER_ARGV[1] || process.cwd();
// Crew agents MUST share the orchestrator's project key (one repo = one lane).
// RELAY_PROJECT is inherited from crew.mjs (the host's resolved key); else fall
// back to the git-repo-root basename — never a loose dir basename that could
// fork the host's "example-container.invalid" into a separate "example-nested" lane.
const PROJ = process.env.RELAY_PROJECT || runnerOption("project") || resolveProject(DIR);
let machineConfig = {};
try { machineConfig = JSON.parse(readFileSync(join(process.env.AGENT_BUS_DIR || process.env.RELAY_DATA_DIR || join(homedir(), ".agent-bus"), "config.json"), "utf8")); } catch {}
const MACHINE_LABEL = machineLabel(machineConfig) || hostId();
const REVIVE_COMMAND = reviveCommand(PERSONA, AGENT, MACHINE_LABEL);

function gitOut(args, cwd = DIR) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8000 });
  return r.status === 0 ? String(r.stdout || "").trim() : "";
}

function seatWorktree(sourceDir) {
  const wt = ensureSeatWorktree({ sourceDir, project: PROJ, agent: PERSONA });
  // #7760: a worktree is a git checkout — it lacks the gitignored files the build needs and cannot
  // resolve relative sibling packages. The project's declaration provides both before the first turn.
  if (wt.root) {
    const decl = readWorktreeDeclaration(wt.root);
    if (decl) {
      const applied = applyWorktreeDeclaration(decl, { root: wt.root, seatDir: wt.dir });
      const lines = wt.created ? provisioningLines(applied) : provisioningLines({ linked: [], provisioned: [], operator: applied.operator, problems: applied.problems });
      for (const l of lines) console.log(`\x1b[2m[runner]\x1b[0m ${l}`);
    }
  }
  return wt.dir;
}

const TURN_DIR = seatWorktree(DIR);
// #15745: a runner launched from inside its own seat worktree has TURN_DIR === DIR; the branch says so.
const IN_SEAT_WORKTREE = TURN_DIR !== DIR || gitOut(["branch", "--show-current"], TURN_DIR) === `seat/${PERSONA}`;
const TEST_SANDBOX = /(?:^|\/)test-home-[^/]+(?:\/|$)/.test(DIR);
const TEST_HUB_DEAD_AFTER_MS = Math.max(100, Number(process.env.TRANTOR_TEST_HUB_DEAD_AFTER_MS) || 120000);

// #13921: an explicit contract base wins; without one, fetch the current origin/main instead of
// trusting a cached local ref from when this seat worktree was created. #17811: a branch that keeps
// its work is told the commit it started from, not a newer main it does not contain.
const originMainHead = (aligning) => {
  spawnSync("git", ["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], { cwd: TURN_DIR, stdio: "ignore", timeout: 20000 });
  const head = gitOut(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main^{commit}"], TURN_DIR);
  return aligning ? head : startedFrom(TURN_DIR, head);
};
const resolvesHere = (sha) =>
  spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: TURN_DIR, stdio: "ignore", timeout: 8000 }).status === 0;

// #6154: opencode records each session with its directory; the newest row for OUR worktree is the
// only session a resume may pin. Fail-open: no row means a fresh turn, never a stranger's session.
const OC_DB = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "opencode.db");
function ocSid(dir) {
  try {
    // opencode stores the directory as IT sees its cwd, which on macOS can be the /private/var
    // realpath of the /var/... path the runner holds — query both spellings.
    const dirs = [dir];
    try { const real = realpathSync(dir); if (real !== dir) dirs.push(real); } catch {}
    return ocSessionId(OC_DB, dirs);
  } catch { return ""; }
}
// RUNNER_SESSION override: an orchestrator seat (bin/orchestrate.mjs) runs the same CLI as a crew
// seat but must live on the bus under its own name (claude-orch:proj), or it would collide with a
// plain claude crew seat on the same project.
const SESSION = process.env.RUNNER_SESSION || `${PERSONA}:${PROJ}`;
// #17851: the hub remembers which keys do the work and which hand it out. Only this process knows.
const ROLE = process.env.RUNNER_SESSION ? "orchestrator" : "seat";
// One keypair per seat, so `deepseek:example-project-a` and `deepseek:trantor` are genuinely different
// identities on the bus rather than one shared string label.
const identity = loadOrCreate(SESSION, "agent");
if (!AGENT) { console.error("usage: crew-runner.mjs <agent> [project-dir]"); process.exit(1); }

// Per-project routing (TDD §12.1): a seat MUST reach the same hub as the project it serves. Reading
// only the global default sent seats on a migrated project to the local hub while their orchestrator
// talked to the remote one — the crew would look alive and record onto a different board entirely.
function hubUrl() {
  if (process.env.RELAY_URL) return process.env.RELAY_URL;
  const argHub = runnerOption("hub");
  if (argHub) return argHub;
  try { return resolveHub(PROJ); } catch {}
  return "http://127.0.0.1:4477";
}
const HUB = hubUrl();
// A definite refusal cannot do useful work. Temporary failures still permit offline work.
const enrolment = await ensureEnrolled(HUB, identity, PROJ);
if (!enrolment.ok && definiteEnrollmentRefusal(enrolment.reason)) {
  console.log(`\x1b[33m[runner]\x1b[0m not enrolled on ${HUB} (${enrolment.reason}); no turn was started`);
  process.exit(1);
}
if (!enrolment.ok && enrolment.reason !== "hub-unreachable") {
  console.log(`\x1b[33m[runner]\x1b[0m not enrolled on ${HUB} (${enrolment.reason}); cards may not record`);
}
// #15736: a remote seat's worktree has no node_modules and its machine may have no pnpm. Install in
// the background (capped); the seat starts either way and a failure costs one bus line.
if (IN_SEAT_WORKTREE && !TEST_SANDBOX) {
  installSeatDeps(TURN_DIR).then(async (r) => {
    if (r.skipped) return;
    if (r.ok) { console.log(`\x1b[2m[runner]\x1b[0m deps installed in ${TURN_DIR} (${r.command})`); return; }
    console.log(`\x1b[33m[runner]\x1b[0m deps install failed in ${TURN_DIR} (${r.command}): ${r.reason}`);
    try {
      const { sfetchJson } = await import("../lib/signed-fetch.mjs");
      await sfetchJson(`${HUB}/send`, {
        identity: loadOrCreate(SESSION, "agent"),
        payload: { from: SESSION, to: "all", project: PROJ, kind: "status", text: `${PERSONA} on ${MACHINE_LABEL}: deps install failed in its worktree (${r.command}): ${r.reason}`.slice(0, 280) },
        signal: AbortSignal.timeout(5000),
      });
    } catch {}
  }).catch(() => {});
}
// #17932: the queue, the position on the bus, an open question and a park live in the seat's one record.
const seatState = await openOwnState();
const releaseState = releaseStateFrom(passedState, seatState.state);
const attemptedVersions = new Set(releaseState?.attempted || []);
const output = watchOutput();
process.on("uncaughtException", (e) => { console.log(`\x1b[31m[runner] UNCAUGHT: ${e?.stack || e}\x1b[0m`); });
process.on("unhandledRejection", (e) => { console.log(`\x1b[31m[runner] UNHANDLED REJECTION: ${e?.stack || e}\x1b[0m`); });
const log = (s) => console.log(`\x1b[38;5;43m[runner]\x1b[0m ${redactKeys(String(s))}`);
const LOGDIR = join(homedir(), ".agent-bus", "logs");
try { mkdirSync(LOGDIR, { recursive: true }); } catch {}
let TURN = releaseState?.turn || 0;
let lastTurnStartedAt = Number(releaseState?.lastTurnStartedAt) || 0;
const TURNLESS_MS = Math.max(50, Number(process.env.RUNNER_TURNLESS_MS) || TURNLESS_AFTER_MS);
let turnlessAlertKey = releaseState?.turnlessAlertKey || "";
// #13923: when THIS seat instance started. A seat name is reused across instances and the board's
// assignee only knows the name, so the my-cards surfaces (relay_board mine, the own-card reroute)
// fence assignments against this stamp — cards assigned before it are a predecessor's (#12138).
// Carried across the in-place release restart; a swap or a fresh `trantor up` stamps anew.
const BOOT_TS = releaseState?.bootTs || Date.now();
// #14067: the jsonl stays the write-ahead log; a TURN row is completed (id, v, machine, verdict
// cut) before it lands on disk, and every turn row drains to the hub right after it is written —
// never awaited, never able to fail the turn. Boot and text rows are recorded and never shipped.
// #14847: the A/B split keys (contract, clocks), set once the flags resolve; empty on the default arm.
let TURN_ROW_TAGS = {};
let ATTEMPT_TAGS = {};
const telemetry = (rec) => {
  const row = isTurnRow(rec) ? completeTurnRow({ ...rec, ...TURN_ROW_TAGS }, MACHINE_LABEL) : rec;
  if (row.attempt) row.attempt = { ...row.attempt, ...ATTEMPT_TAGS };
  try { appendFileSync(join(LOGDIR, `${PERSONA}-${PROJ}.jsonl`), JSON.stringify(row) + "\n"); } catch {}
  if (isTurnRow(rec)) void shipTurnRows({ persona: PERSONA, project: PROJ, hub: HUB, log, machine: MACHINE_LABEL });
};
// The boot line records the HUB this runner bound to, so a split-brain is diagnosable from disk.
telemetry({ ts: Date.now(), persona: PERSONA, agent: AGENT, project: PROJ, boot: true, hub: HUB, pid: process.pid,
  runnerId: process.env?.CREW_RUNNER_ID, version: bootVersion });
// #14067: ship at boot too, so rows written while the hub was down go out without waiting for a turn.
void shipTurnRows({ persona: PERSONA, project: PROJ, hub: HUB, log, machine: MACHINE_LABEL });
// A seat can open a terminal window on a machine whose owner never asked for one and does not know
// what they are looking at. "◤ CLAUDE ◢ trantor crew · fleet" tells that person nothing: not what
// started, not what it will do, not how to stop it. RUNNER_TITLE names it in full and RUNNER_ABOUT
// explains it, printed once on the first turn.
const TITLE = process.env.RUNNER_TITLE || `trantor crew · ${PROJ}`;
const ABOUT = process.env.RUNNER_ABOUT || "";
let aboutShown = false;
const banner = (trigger) => {
  console.log(`\x1b[2J\x1b[H\x1b[48;5;236m\x1b[38;5;43m  ◤ ${AGENT.toUpperCase()} ◢  ${TITLE} · turn ${TURN} · ${trigger}${MODEL ? ` · ${MODEL}` : ""}  \x1b[0m\n`);
  if (ABOUT && !aboutShown) { aboutShown = true; console.log(`\x1b[2m${ABOUT}\x1b[0m\n`); }
};

// Going on without the record would lose what it holds, and saving would destroy it.
async function openOwnState() {
  try { return openSeatState(join(homedir(), ".agent-bus"), PERSONA, PROJ, { agent: AGENT, session: SESSION }); }
  catch (error) {
    if (!(error instanceof NewerSeatState)) throw error;
    const text = `${SESSION} did not start on ${MACHINE_LABEL}: ${error.message}. Nothing was changed. Update Trantor there, then: ${REVIVE_COMMAND}`;
    console.error(`[runner] ${text}`);
    // One key, so a supervisor that keeps starting this seat says it once.
    await api("/send", { from: SESSION, to: "all", project: PROJ, kind: "status", text, key: `capture:seat-record:${SESSION}:${error.version}` }).catch(() => {});
    process.exit(1);
  }
}

/// The hub's answer. A refusal throws HubRefusal, so its body is never taken for data; `withStatus` hands both back.
/// Whatever goes wrong with the hub carries `fromHub`, so the main loop can tell it from an error of its own.
async function api(path, body, withStatus = false) {
  try { return await askHub(path, body, withStatus); }
  catch (error) { error.fromHub = true; throw error; }
}
async function askHub(path, body, withStatus) {
  let payload;
  if (body) {
    payload = { ...body };
    if (path === "/register") {
      payload.role = ROLE;
      payload.machine = MACHINE_LABEL;
      payload.runnerId = process.env.CREW_RUNNER_ID || "";
    }
  }
  const opts = body
    ? { method: "POST", headers: { "content-type": "application/json", connection: "close" }, body: JSON.stringify(payload) }
    : { headers: { connection: "close" } };   // fresh socket per call — long-polls on stale keep-alive sockets reset
  // Sign as THIS seat. Unsigned calls are 401 on an enforce hub, and because the runner fails open
  // that shows up as a seat that quietly records nothing rather than one that errors.
  const url = HUB + path;
  const sig = signedHeaders(identity, url, opts);
  // A long-poll whose socket dies silently would hang fetch forever, so every call carries a
  // deadline of the poll's own wait window plus slack; a dead poll surfaces as a retryable error.
  const waitS = Number((path.match(/[?&]wait=(\d+)/) || [])[1] || 0);
  const r = await fetch(url, { ...opts, headers: { ...opts.headers, ...sig }, signal: AbortSignal.timeout((waitS + 30) * 1000) });
  const json = await r.json();
  if (withStatus) return { status: r.status, json };
  if (!r.ok) throw new HubRefusal(path, r.status, json);
  return json;
}

// ---- cmux sidebar integration ----
// When this runner is inside a cmux surface (CMUX_SURFACE_ID is auto-set there), push its live state into
// cmux's sidebar for THIS seat. An inside process is allowed by cmux's default cmuxOnly socket mode — no
// allowAll needed. Fail-silent + short timeout; must never block or slow a turn.
const CMUX_BIN = process.env.CMUX_BIN
  || (existsSync("/Applications/cmux.app/Contents/Resources/bin/cmux") ? "/Applications/cmux.app/Contents/Resources/bin/cmux" : "cmux");
const inCmux = () => !!process.env.CMUX_SURFACE_ID;
// Brand colors — the SAME hexes the desktop app's Avatar.tsx uses, so a seat is the same color in
// the cmux sidebar and the Trantor app. cmux status icons are a fixed named set (no images), so an
// actual LLM logo in the pill is not possible — brand COLOR + the agent's name in the label is the
// closest cmux allows.
const BRAND_HEX = { claude: "#D97757", codex: "#e8e8ee", openai: "#e8e8ee", deepseek: "#5786FE",
  dsh: "#4D6BFE",
  kimi: "#8b8bf5", moonshot: "#8b8bf5", glm: "#5ea0f5", zai: "#5ea0f5", gemini: "#8E75B2", openrouter: "#94A3B8" };
function cmuxStatus(value, color, icon = "robot", opts = {}) {
  if (!inCmux()) return;
  // Label with the REAL seat identity (this is the DISPLAY path, distinct from the bus identity).
  // Pill = "<agent> · <state>" in the agent's brand color; alerts keep their alarm color.
  const col = opts.alert ? color : (BRAND_HEX[AGENT.toLowerCase()] || color);
  try { spawnSync(CMUX_BIN, ["set-status", SESSION, `${PERSONA} · ${AGENT} · ${value}`, "--color", col, "--icon", icon, "--priority", String(opts.priority ?? 0)], { stdio: "ignore", timeout: 1500, env: { ...process.env, CMUX_QUIET: "1" } }); } catch {}
}
// herdr drops a pane's agent registration when the process inside exits, and a seat's CLI exits
// every turn, so re-report at each turn boundary. Argument order: pane id FIRST, then the flags.
function herdrAgent(state) {
  try {
    const f = join(homedir(), ".agent-bus", "crew-windows.txt");
    if (!existsSync(f)) return;
    const row = readFileSync(f, "utf8").split("\n")
      .map(l => l.split("\t"))
      .filter(c => c.length >= 4 && c[0] === PROJ && c[1] === "herdr" && c[2] === PERSONA)
      .pop();
    if (!row || !row[3]) return;
    const resumeArgv = runnerResumeArgv({ agent: AGENT, driver: cli.pinned ? "opencode" : DRIVER, persona: PERSONA, dir: DIR,
      runnerPath: join(import.meta.dirname, "crew-runner.mjs"), model: MODEL, effort: EFFORT,
      project: PROJ, hub: HUB, sessionId: sid });
    const args = herdrReportArgs({ pane: row[3], agent: AGENT, state, sessionId: sid, resumeArgv });
    spawnSync("herdr", args, { stdio: "ignore", timeout: 1500 });
  } catch { /* no herdr, or no row for this seat: the cmux/tmux paths do not need it */ }
}

function cmuxLog(message, level = "info") {
  if (!inCmux()) return;
  try { spawnSync(CMUX_BIN, ["log", String(message).slice(0, 200), "--level", level], { stdio: "ignore", timeout: 1500, env: { ...process.env, CMUX_QUIET: "1" } }); } catch {}
}

// ---- per-CLI invocation (first turn vs resume turn). {P} = prompt file path ----
// CREW_MODEL env pins the model: each CLI gets its own flag via {M} (empty when unset).
let MODEL = process.env.CREW_MODEL || runnerOption("model");
// opencode expects provider/model. A BARE id for the `deepseek` agent qualifies to its
// own provider; `opencode` ids must already be provider-qualified (e.g.
// `zai-coding-plan/glm-5.1`) — never assume `deepseek/` for opencode (that mangled
// ZAI-coding-plan models into deepseek/…). `scrooge route` returns qualified ids.
if (MODEL && !MODEL.includes("/") && AGENT === "deepseek") MODEL = `deepseek/${MODEL}`;
const CLI = {
  codex:    { first: `codex exec{M}{R} --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox "$(cat {P})" < /dev/null`,
              next:  `codex exec resume --last{M}{R} --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox "$(cat {P})" < /dev/null`,
              nextById: `codex exec resume {SID}{M}{R} --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox "$(cat {P})" < /dev/null`, mflag: " -m " },
  agy: AGY_SEAT_COMMANDS,
  gemini:   { first: `gemini --yolo{M} -p "$(cat {P})"`,
              next:  `gemini --yolo{M} -r latest -p "$(cat {P})"`,
              nextById: `gemini --yolo{M} -r {SID} -p "$(cat {P})"`, mflag: " -m " },
  // kimi-code (successor to kimi-cli) has no --print (-p alone is non-interactive), REJECTS
  // --yolo in prompt mode (prompt mode auto-approves tools), and emits session_-prefixed ids.
  kimi:     { first: `kimi{M} -p "$(cat {P})" < /dev/null`,
              // -S resumes; kimi-code 0.34 silently ignores -r (its own exit hint still prints -r) and
              // opens a new session, so every kimi turn ran cold with no history
              next:  `kimi{M} -S {SID} -p "$(cat {P})" < /dev/null`, mflag: " --model ", sid: /To resume this session:\s*kimi (?:-r|-S|--session) (\S+)/ },
  // #6154: `run -c` resumes the globally last session on this machine, any project's, and its stored
  // directory becomes the path root. So every spawn pins --dir and a resume pins -s (ocSid below).
  deepseek: { first: `opencode run --dir {DIR}{M} "$(cat {P})"`,
              next:  `opencode run --dir {DIR} -s {SID}{M} "$(cat {P})"`, mflag: " -m ", pinned: true, env: join(homedir(), ".token-scrooge", ".env") },
  opencode: { first: `opencode run --dir {DIR}{M} "$(cat {P})"`,
              next:  `opencode run --dir {DIR} -s {SID}{M} "$(cat {P})"`, mflag: " -m ", pinned: true, env: join(homedir(), ".token-scrooge", ".env") },
  // OpenRouter rides the opencode CLI exactly like deepseek/glm, but under its OWN agent label so
  // its bus identity is `openrouter:<project>` (RELAY_AGENT is set per-spawn) — never colliding with
  // the glm `opencode` seat. Model ids come pre-qualified (`openrouter/<vendor>/<model>`). Sources
  // the token-scrooge .env so an existing OPENROUTER_API_KEY authenticates with no extra wiring.
  openrouter: { first: `opencode run --dir {DIR}{M} "$(cat {P})"`,
              next:  `opencode run --dir {DIR} -s {SID}{M} "$(cat {P})"`, mflag: " -m ", pinned: true, env: join(homedir(), ".token-scrooge", ".env") },
  claude:   { first: `claude{M}{C} -p "$(cat {P})" --permission-mode bypassPermissions --dangerously-skip-permissions`,
              firstById: `claude{M}{C} --session-id {SID} -p "$(cat {P})" --permission-mode bypassPermissions --dangerously-skip-permissions`,
              next:  `claude -c{M}{C} -p "$(cat {P})" --permission-mode bypassPermissions --dangerously-skip-permissions`,
              nextById: `claude --resume {SID}{M}{C} -p "$(cat {P})" --permission-mode bypassPermissions --dangerously-skip-permissions`,
              // TDD §4.6: a state step is a fresh `claude -p` (no `-c`) carrying the assembled prefix, held
              // to the TurnResult grammar by --json-schema; test/state/test-runner-state.mjs pins the strings.
              stateNext: `claude{M}{C} -p "$(cat {P})" --permission-mode bypassPermissions --dangerously-skip-permissions --output-format json --json-schema "$(cat {S})"`,
              mflag: " --model " },
  // DeepSeek Harness: every turn is a fresh session (headless has no resume), so the seat leans on
  // the wake prompt and the board. `trantor connect` builds ~/.dsh/profiles/trantor; no model flag.
  dsh:      { first: `dsh --profile trantor "$(cat {P})" < /dev/null`,
              next:  `dsh --profile trantor "$(cat {P})" < /dev/null`, mflag: "", env: join(homedir(), ".token-scrooge", ".env") },
};
// BYOM: any agent label that isn't a known native CLI is treated as an opencode-driven provider
// seat (opencode is the universal adapter). This is what lets a BROUGHT provider — `trantor up
// <label>:<provider>` for any opencode vendor the user configured — run with no per-provider code
// here; its model id arrives pre-qualified (`<provider>/<model>`) as CREW_MODEL.
const NATIVE = new Set(["codex", "gemini", "kimi", "claude", "dsh"]);
const requestedDriver = process.env.CREW_SWAP_DRIVER || AGENT;
const DRIVER = requestedDriver === "gemini"
  ? selectGeminiDriver(name => spawnSync("/usr/bin/which", [name], { stdio: "ignore", timeout: 3000 }).status === 0)
  : requestedDriver;
if (!DRIVER) { console.error("Gemini needs agy, or legacy gemini with a paid GEMINI_API_KEY. Install Antigravity and run agy login."); process.exit(1); }
const cli = CLI[DRIVER] || (NATIVE.has(AGENT) ? null : CLI.opencode);
if (!cli) { console.error(`unknown agent '${AGENT}' (native: ${[...NATIVE].join(", ")}; any other name = an opencode provider seat)`); process.exit(1); }
if (!CLI[AGENT]) log(`'${AGENT}' is not a built-in seat — running it as an opencode provider (BYOM)`);

// #7777: the launcher resolved the model catalog's per-difficulty effort for this seat and sent
// it as CREW_EFFORT (JSON from bin/crew/core.mjs runnerCommand). The runner applies the
// parameters the CLI can carry (codex -c model_reasoning_effort / claude --effort / opencode
// --variant) and logs ONE line saying what it set — or that the model is uncatalogued.
const EFFORT = (() => { try { return JSON.parse(process.env.CREW_EFFORT || runnerOption("effort") || "null"); } catch { return null; } })();
const EFFORT_FLAG = EFFORT ? cliEffortFlag(DRIVER, EFFORT) : { flag: "", text: "" };

// RUNNER_RULES / RUNNER_KICKOFF env overrides: the runner is also the substrate for non-crew
// always-on seats (the fleet DUTY agent, bin/duty.mjs) whose doctrine is not "work your card".
const RULES = process.env.RUNNER_RULES || seatRules({ session: SESSION, turnDir: TURN_DIR, proj: PROJ });

// #14847: the seat-contract variant and per-seat turn clocks, for the lean-vs-full A/B in
// Both default OFF: with neither flag set, SEAT_RULES === RULES,
// every turn still carries the ranked lessons, and the clocks are the global ones. Process env wins;
// ~/.agent-bus/.env fills a name the launcher did not set (the #7159 rule the state flags follow).
const RUNNER_FLAG_FILE = parseEnvFile(defaultFlagsFile());
const runnerFlag = (name) => (process.env[name] !== undefined ? process.env[name] : (RUNNER_FLAG_FILE[name] ?? ""));
const CONTRACT = contractVariant(runnerFlag(LEAN_CONTRACT_ENV), { persona: PERSONA, agent: AGENT });
const SEAT_RULES = seatContract({ variant: CONTRACT, rules: RULES, override: !!process.env.RUNNER_RULES,
  seat: { session: SESSION, turnDir: TURN_DIR, proj: PROJ } }).rulesText;
const turnContract = (lessonsRaw, trigger) => seatContract({ variant: CONTRACT, rules: SEAT_RULES, override: true, lessonsRaw, trigger });
const SEAT_CLOCKS = seatTimeouts(runnerFlag(SEAT_TIMEOUTS_ENV), { persona: PERSONA, agent: AGENT });
if (CONTRACT === "lean") log(`\x1b[36mseat contract: LEAN (${LEAN_CONTRACT_ENV}=${runnerFlag(LEAN_CONTRACT_ENV)}) — ${SEAT_RULES.length} chars of rules, no lessons block\x1b[0m`);
if (SEAT_CLOCKS.from) log(`\x1b[36mturn clocks: per-seat override from ${SEAT_TIMEOUTS_ENV}["${SEAT_CLOCKS.from}"] ${JSON.stringify(SEAT_CLOCKS.override)}\x1b[0m`);
for (const e of SEAT_CLOCKS.errors) log(`\x1b[33mturn clocks: ${e} — using the global clocks\x1b[0m`);

// ---- the pulse --------------------------------------------------------------
// RUNNER_PULSE_MS re-runs an orchestrator seat's mission note on a cadence when the bus is silent;
// an empty mission means STAND BY, never invented work.
const PULSE_MS = Math.max(0, Number(process.env.RUNNER_PULSE_MS || 0));
const MISSION_FILE = process.env.RUNNER_MISSION_FILE || "MISSION.md";
const PULSE_PROMPT = `[pulse] Re-read your mission note (${MISSION_FILE} in your working directory) and continue your mission. Check on your children and your board, unblock what is stuck, and record what you did. If the mission note is missing, empty, or has no actionable mission, reply ONLY that you are standing by and end your turn — do NOT invent work, create files, or spawn anything.`;

// ---- failure visibility ----------------------------------------------------
// A failed turn would otherwise re-park green on the bus; every non-zero turn is surfaced in real
// time so the orchestrator and `trantor swap` can react, and presence flips to errored/down.
let consecFails = 0;
// The failure state the room has already been told: a seat that is down stays down, and repeating
// it every retry costs a turn for every live seat (monitoring doctrine: duration, not repetition).
let announced = "";
let lastErrText = "";
let lastFailureTail = "";
let lastPermissionReject = null;
// #5481: the turn exited 0 with a NULL/empty transcript — the Inception/Mercury trap. The provider
// burned its whole max_tokens budget on internal reasoning and returned a null completion; the
// runner used to read that silence as a clean turn while nothing was produced.
let lastEmptyOutput = false;
// #7759: exit 0 with bytes on the stream but neither a changed worktree nor substantive output —
// the CLI printed its banner and quit. The both-streams-silent rule above stays; this is the
// second, harder-to-see empty shape.
let lastEmptyTurn = false;
// #10197: exit 0 on a turn BOUND to a card contract with neither a new commit nor a card move to
// testing/done — the example-project-e shape (48s, prose, card still todo, announced done). The card's status
// at turn end rides along so the assigner's notice can name it.
let lastNoDelivery = false;
let lastNoDeliveryStatus = "";
const ERRF = join(homedir(), ".agent-bus", `err-${PERSONA}-${PROJ}.txt`);
const DUTY_NUDGES = process.env.RUNNER_DUTY_NUDGES === "1";
const DUTY_NUDGE_STATE = process.env.RUNNER_DUTY_NUDGE_STATE
  || join(homedir(), ".agent-bus", "duty-nudged.json");
const TRANSCRIPT_DIR = claudeTranscriptDir(TURN_DIR, homedir());

function startDutyNudgeWatcher(plan, sinceMs) {
  if (!DUTY_NUDGES || !plan.items.length) return () => {};
  const stopPath = join(homedir(), ".agent-bus", `duty-nudge-watch-${process.pid}-${TURN + 1}.stop`);
  try { unlinkSync(stopPath); } catch {}
  const child = spawn(process.execPath, [
    join(import.meta.dirname, "duty-nudge-watch.mjs"), TRANSCRIPT_DIR, DUTY_NUDGE_STATE,
    String(sinceMs), JSON.stringify(plan), stopPath,
  ], { detached: true, stdio: "ignore" });
  child.unref();
  return () => { try { writeFileSync(stopPath, ""); } catch {} };
}

// ---- undelivered wake messages (the runner owns delivery, not the hub) ----
// The hub hands a message out exactly once, so a turn that died took its wake with it. Here a
// message is consumed only when a turn exits 0; the queue lives on disk and retries on backoff.
function saveSeat(patch) {
  try { seatState.update(patch); } catch (error) { log(`seat record not saved: ${error.message}`); }
}
// #9778: the seat's recorded containers, persisted per seat so a card close, a park or
// `trantor down <seat>` can stop what the seat started even after this runner is gone.
const DOCKERF = dockerStatePathFor(PERSONA, PROJ);
const DOCKER_SEAT = `${PERSONA}:${PROJ}`;
// One bus line per sweep, naming what was stopped; docker absent sweeps stay silent by contract.
async function janitorStop(why, card, { checksPending = false } = {}) {
  // #18948: the card left the seat, so simulators recorded for it may age out of the registry.
  try {
    // A pending check can return this card to the seat. Keep its packages without
    // spending another hub request on unrelated cards after every repair turn.
    let nextContract = true;
    if (!checksPending) {
      const response = await api(`/tasks?project=${encodeURIComponent(PROJ)}`);
      const tasks = Array.isArray(response.tasks) ? response.tasks : null;
      nextContract = !tasks || tasks.some(task => task.assignee === SESSION && task.id !== card && ["todo", "doing"].includes(task.status));
    }
    await cleanFinishedSeat({ project: PROJ, seat: PERSONA, worktree: TURN_DIR, card,
      lastRoundStartedAt: lastTurnStartedAt, nextContract, log });
  } catch (error) { log(`output cleanup deferred: ${error.message}`); }
  try {
    finishCardSimulators({ fs: { readFileSync, writeFileSync, renameSync }, home: homedir(),
      exec: (file, args) => spawnSync(file, args, { encoding: "utf8", timeout: 5000 }) }, { project: PROJ, seat: PERSONA, card });
  } catch (error) { log(`simulator release deferred: ${error.message}`); }
  const r = dockerSweep({ path: DOCKERF, card, owner: DOCKER_SEAT });
  if (r.skipped || !r.stopped.length) return;
  const text = `🧹 ${SESSION} stopped ${r.stopped.length} container(s) (${why}): ${r.stopped.join(", ")}${r.failed.length ? ` · could not stop: ${r.failed.join(", ")}` : ""}`;
  log(text);
  await api("/send", { from: SESSION, to: "all", text, project: PROJ, kind: "status" }).catch(() => {});
}
// Inbox reads dedupe context across turn boundaries; #14520 contracts still need a matching outcome.
// Persist the cards the seat had moved to testing or done with the read ids, so later moves cannot consume old work.
let seenLedger = [];
let pendingCursor = null;
// A cap, so a long outage cannot grow the queue without bound. Overflow drops the OLDEST and says
// so on the bus — a silent drop is the exact failure this whole mechanism exists to end.
const PENDING_MAX = 50;
// Redelivery backoff: fast first, landing at 15 minutes ("properly down", not a retry storm).
// TRANTOR_RETRY_MS (comma-separated ms) shortens the ladder for the redelivery drill.
const RETRY_MS = (() => {
  // Guard the UNSET case explicitly: "".split(",") is [""], Number("") is 0, and a >=0 filter
  // accepted it — so every production runner got a ZERO backoff and a failing seat became a
  // retry storm (observed live: 43 crashed turns in ~3 minutes on the first dsh seat). The
  // hermetic drill never caught it because it always SET the override.
  const raw = process.env.TRANTOR_RETRY_MS;
  const custom = raw ? raw.split(",").map(Number).filter(n => Number.isFinite(n) && n > 0) : [];
  return custom.length ? custom : [30e3, 60e3, 120e3, 300e3, 900e3];
})();
// #7756: while an ask awaits its answer the contract's wake stays owed but is NOT redelivered —
// a direct reply, the original recipient or the project orchestrator can release it.
let awaitingAsk = null;
let baseReadFailure = null;
// #7756: set the moment an answer releases a held ask, consumed by the next deliverWake — the
// answer resumes the held session unless it carries a replacement contract.
let askReleased = false;
let askAnswerId = 0;   // the message that answered it, so the next turn shows it with the work
// The bus is the record of a turn that ended by ASKING: an open kind:ask contract from this
// session. deliverWake judges each clean wake turn against /contracts — an open ask renames the
// ledger row "asked" and HOLDS the wake (no failure count, no backoff, no park) until the answer.
let turnAsk = null;
async function askJudge(startedAt) {
  try {
    const r = await api(`/contracts?session=${encodeURIComponent(SESSION)}&project=${encodeURIComponent(PROJ)}`);
    const rows = [...(r?.contracts || []), ...(r?.abandonedContracts || []),
      ...(r?.supersededContracts || []), ...(r?.ackContracts || [])];
    const ask = askDuringTurn(rows, startedAt);
    turnAsk = ask && !ask.answered ? { id: ask.id, to: String(ask.to || "") } : null;
    return ask ? redactKeys(askedVerdict(ask)) : null;
  } catch { return null; }
}

// A device may own a legacy ask. Only newer direct wakes can answer it, never the
// original contract saved alongside the question when the runner stopped.
async function askAnswer(ask, messages, orchestrator) {
  const direct = messages.filter(m => m.to === SESSION && Number(m.id) > ask.id);
  if (!direct.length) return null;
  const answer = direct.findLast(m => Number(m.re) === ask.id || m.from === ask.to);
  if (answer) return answer;
  const target = orchestrator ?? await orchestratorTarget();
  return target && direct.findLast(m => m.from === target);
}

function savePending(wake, bcast) {
  saveSeat({ cursor: pendingCursor, wake, bcast, seen: seenLedger, ask: awaitingAsk });
}
// #15362: owed entries end when their work is over — card done, card reassigned, past the TTL.
const OWED_TTL = Number(process.env.TRANTOR_OWED_TTL_MS) > 0 ? Number(process.env.TRANTOR_OWED_TTL_MS) : OWED_TTL_MS;
const cardHolds = new CardHolds({ session: SESSION, waits: RETRY_MS, ttlMs: OWED_TTL, saved: seatState.state.holds,
  save: holds => saveSeat({ holds }),
  readCard: id => api(`/card?project=${encodeURIComponent(PROJ)}&id=${id}`).then(r => r?.task || null, () => null) });
const foreignCard = card => `card #${card} isn't assigned to me`;
const foreignStatus = card => `waiting: ${foreignCard(card)}`;
/// A held contract is not judged here: its card belongs to somebody else until it is assigned.
async function pruneOwed(queue, when) {
  const messages = cardHolds.free(queue);
  const cardOf = async id => (await api(`/card?project=${encodeURIComponent(PROJ)}&id=${id}`))?.task || null;
  const r = await pruneOwedWake(messages, { session: SESSION, cardOf, ttlMs: OWED_TTL });
  if (r.dropped.length) {
    const text = owedDropNote(SESSION, r.dropped, when);
    log(`\x1b[33m${text}\x1b[0m`);
    await api("/send", { from: SESSION, to: "all", project: PROJ, kind: "status", text }).catch(() => {});
  }
  return { ...r, kept: queue.filter(m => cardHolds.has(m) || r.kept.includes(m)) };
}
// Auth failures in TURN OUTPUT: opencode prints its auth error and still exits 0 (#5405). The rules
// live in lib/classify-failure.mjs (#5868); runTurn judges only the CLI's own output, not the echo.
function classify(exit) {
  if (runTurn.memoryFailure) return runTurn.memoryFailure.reason;
  // lastTurnCut lets a boxed turn's 137 read as the sweep's SIGKILL (#7099); without the cut
  // marker the same exit stays a crash, exactly as classifyFailure's cut rule draws it.
  const { reason, matched, window } = classifyFailure(exit, lastErrText, lastEmptyOutput, lastEmptyTurn, lastTurnCut);
  log(`classified ${reason}${window ? ` (${window})` : ""} because ${matched}`);
  return reason;
}

let lastKnownPeers = [];
async function currentPeers() {
  try {
    const r = await api("/peers");
    if (Array.isArray(r?.peers)) {
      lastKnownPeers = r.peers;
      return r.peers;
    }
    return lastKnownPeers;
  } catch {
    return lastKnownPeers;
  }
}

async function orchestratorTarget(messages = []) {
  return resolveOrchestratorTarget({
    messages,
    session: SESSION,
    project: PROJ,
    fetchPeers: currentPeers,
  });
}

async function reportFailure(exit, trigger, undelivered = 0, reasonOverride = "", contractMessages = []) {
  consecFails++;
  const reason = reasonOverride || classify(exit);
  const down = consecFails >= 2;
  const status = down ? `down: ${reason} · ${consecFails} fails` : `errored: ${reason}`;
  await api("/register", { session: SESSION, project: PROJ, status, persona: PERSONA, agent: AGENT, llm: AGENT, model: MODEL, kind: "agent", adapterVersion: CREW_ADAPTER_VERSION }).catch(() => {});
  const hint = reason === "exhausted" ? " — needs `trantor swap`"
    : reason === "stalled" ? " — CLI silent for the whole watchdog window: check the provider, or `trantor swap`"
    : reason === "auth" ? " — check credentials"
    // #14850: the account lacks the pinned model; the provider's own line is the reason.
    : reason === "model-access" ? ` — ${MODEL || "the model"}: ${modelAccessDenied(lastErrText)?.matched || "access denied"}; this account can't use it, \`trantor swap\` to a model it has`
    : reason === "backend-error" ? " — provider backend error (NOT quota): retry, or `trantor swap` to another provider"
    : reason === "missing-cli" ? " — CLI not on PATH"
    // #9919: the sandbox refused a path outside the worktree — the fix is where the scratch goes.
    : reason === "permission-rejected" ? " — the sandbox refuses paths outside the worktree: keep scratch (logs, baselines, temp files) under <worktree>/.agent-bus-out"
    // #5481: name the suspected trap, not just the symptom — the dial lives in the provider's
    // opencode model config (limit.output), not in the runner.
    : reason === "empty-output" ? (AGENT === "inception"
        ? " — inception: raise max_tokens — diffusion burns budget on reasoning"
        : DRIVER === "agy" ? " — agy said nothing and left nothing: no new commit, no card move, no reply"
        : " — exit 0 with NULL output: raise the provider's max_tokens (reasoning may be eating the budget)")
    : "";
  // The count of messages this seat is HOLDING is the operator-actionable half of a failure: a
  // crashed pulse costs nothing, a crashed turn sitting on three escalations is someone waiting.
  const held = undelivered ? ` · holding ${undelivered} undelivered message${undelivered > 1 ? "s" : ""} (${runTurn.memoryFailure ? "no automatic retry" : "will retry"})` : "";
  // #5869: the broadcast quotes failure context; keys never ride the bus.
  const text = redactKeys(down
    ? `🛑 ${SESSION} DOWN — ${consecFails} consecutive failures (${reason}, exit ${exit})${hint}${held}`
    : `⚠️ ${SESSION} turn FAILED (${trigger}, exit ${exit} · ${reason})${hint}${held}`);
  // Announce a CHANGE of state, never the continuation of one. The registered status above already
  // carries "down: exhausted · N fails" for anyone who looks, which is state and costs nobody a
  // turn; the broadcast is the event, and an unchanged state is not an event.
  const state = `${down ? "down" : "error"}:${reason}`;
  if (state !== announced) {
    announced = state;
    await api("/send", { from: SESSION, to: "all", text, project: PROJ, kind: "status" }).catch(() => {});
    // #5684/#15351: direct state-change alert goes to the current contract's sender or the
    // project's registered orchestrator from /peers, never a name built from this host.
    const orch = await orchestratorTarget(contractMessages);
    if (orch && orch !== SESSION) await outbox.post({ from: SESSION, to: orch, text, project: PROJ, kind: "alert" });
  } else {
    log(`still ${state} (${consecFails} fails) — already announced, staying quiet`);
  }
  cmuxStatus(down ? "down" : "error", "#ef6a6a", "alert", { alert: true, priority: 90 }); herdrAgent("blocked"); cmuxLog(`turn failed: ${reason} (exit ${exit})`, "error");
  log(`\x1b[31mreported failure to bus: ${reason} (exit ${exit})\x1b[0m`);
  return reason;
}

const refusals = createRefusals({
  session: SESSION, log, notify: (pairs, text) => notifyAssigners(pairs, text, 280, "", true), orchestrator: () => orchestratorTarget(),
  loginGone: () => signedOut(DRIVER, { cwd: TURN_DIR }),
  note: (id, text) => api("/task/update", { id, note: text, by: SESSION }).catch(() => {}),
  alert: (to, text) => api("/send", { from: SESSION, to, text: redactKeys(text), project: PROJ, kind: "alert" }).catch(() => {}),
});

// A kickoff or pulse the provider refused leaves the seat free; any other failure is reported as one.
async function reportUnaskedFailure(exit, trigger, undelivered = 0, contractMessages = []) {
  const refusal = runTurn.memoryFailure || lastTurnCut ? null : await refusals.settle({ exit, text: lastErrText, trigger });
  if (refusal?.reason === "refused") return registerStatus("idle", { phase: "idle", phaseSince: Date.now() });
  let reason = refusal?.reason || classify(exit);
  if (reason === "rate-limited") {
    const brake = await readBrake(0);
    if (brake.wait) {
      log(`the ${trigger} was turned away: ${brakeText(brake)}`);
      return registerStatus("idle", { phase: "idle", phaseSince: Date.now() });
    }
    reason = "exhausted";
  }
  await reportFailure(exit, trigger, undelivered, reason, contractMessages);
}

/// After "too many requests" (#19040): how long to wait, with the balance rows that were read for it.
async function readBrake(tries) {
  const rows = await balanceRows();
  return { rows, ...shortBrake({ tries, rows, seat: quotaSeat(), named: parseResetAt(lastErrText) }) };
}

// ---- a dead seat is not retried (#6134) -------------------------------------------------------
// Against a spent plan or a rejected key the ladder never succeeds, so those two reasons PARK:
// queue kept, ladder stopped, room told once with the reset time. `trantor up` resumes.
let parkAlertTarget = "";
// #7914: the park this seat is currently sitting in, or null. Read by the poll loop, which ends a
// bounded one the moment somebody sends a waking direct message, and cleared by any turn that lands.
let parkState = restorePark(releaseState);
let parkAnnounced = !!parkState;   // the runner before a release restart already told the room
// #13949: unpark already told the room the episode ended, so the next reportHealthy must not echo
// a second "recovered" for the same landing. Consumed on every reportHealthy call, used or not.
let parkRecovered = false;
// #13949: is this park call the START of an episode or a retry inside a live one? A window-lift
// retry that parks AGAIN for the same reason never left the episode, and the room already holds
// its one notice — re-sending it every window is how one park became 10 identical DMs (#13949).
// Read BEFORE parkSeat, which overwrites parkState.
const sameParkEpisode = (reason) => !!(parkState && parkState.reason === reason);
// #13949: a park notice owes its reader the END of the wait, not only its cause — a bounded park
// names the resume clock (and the shortcut), a wall says it holds. Read after parkSeat sets it.
function parkLifts() {
  if (parkState?.reason === "exhausted" && !(parkState.until < Number.MAX_SAFE_INTEGER)) return ` · ${parkDescription(parkState, Date.now(), REVIVE_COMMAND)}`;
  if (parkState?.bounded) return ` · resumes ${new Date(parkState.until).toLocaleTimeString()} (a waking direct message ends it now)`;
  // #15489: a wall with a known reset (the weekly window's end) says when it lifts, not "never".
  return parkState && parkState.until < Number.MAX_SAFE_INTEGER
    ? ` · retries when the window ends, ${new Date(parkState.until).toLocaleString()}; \`${REVIVE_COMMAND}\` starts it now`
    : " — not retrying";
}
// #13474: uncommitted work in the seat worktree is saved on the seat branch when a turn is cut or
// the seat parks, so the next seat starts from it. One log line, only when something was saved.
function saveWipLogged(why) {
  const sha = sessionCard > 0 ? saveWip(TURN_DIR, sessionCard) : "";
  if (sha) log(`\x1b[33msaved uncommitted work as ${sha.slice(0, 8)} on the seat branch (${why})\x1b[0m`);
  return sha;
}

async function parkSeat(reason, undelivered, resetHint = 0, { evidence = "", announce = true, assigners = [] } = {}) {
  const renewed = sameParkEpisode(reason);   // #13949: a retry re-parking inside a live episode
  saveWipLogged(`parked: ${reason}`);
  // A seat that went QUIET printed no wall message to parse (#6131), so its own balance row is the
  // only place the reset time exists. Output first when there is any: it is this turn's evidence.
  const resetAt = runTurn.memoryFailure ? 0 : (parseResetAt(lastErrText) || resetHint);
  // Quota parks retain their reset across renewals; other timed parks use the retry window.
  parkState = nextPark(parkState, { reason, resetAt, estimate: resetAt === resetHint, windowMs: PARK_WINDOW_MS, evidence, held: undelivered });
  const { until, bounded } = parkState;
  const when = until < Number.MAX_SAFE_INTEGER ? new Date(until).toLocaleString() : "";
  const waitFor = reason === "exhausted" ? parkDescription(parkState, Date.now(), REVIVE_COMMAND)
    : when ? `until ${when}` : `until \`${REVIVE_COMMAND}\``;
  // The park is a STATE, and every reader of it is off the bus: `trantor seat-why`, the app, the
  // operator at a terminal an hour later. The message below is the event; the record is the state.
  persistPark();
  if (announce && !parkAnnounced) {
    parkAnnounced = true;
    // #7752: a stalled park names the CLI and its model — the swap decision needs both, and this
    // line is the one place the room reads them together.
    const named = reason === "stalled" ? ` — ${AGENT}${MODEL ? `, model ${MODEL}` : " (cli default model)"}` : "";
    // #7914: the notice carries its own evidence. A reader who has to open three logs to learn
    // which turns died and how is a reader who does not look, which is how 46 minutes passed.
    const why = evidence ? ` · ${evidence}` : "";
    const text = redactKeys(`⛔ ${SESSION} PARKED (${reason}${named}) — holding ${undelivered} message(s), redelivery stopped · ${waitFor}${bounded ? " · a waking direct message ends the park now" : ""}${why}`);
    await outbox.post({ from: SESSION, to: "all", text, project: PROJ, kind: "status" });
    const orch = await orchestratorTarget();
    if (orch && orch !== SESSION && !assigners.some(a => a.from === orch)) {
      parkAlertTarget = orch;
      await outbox.post({ from: SESSION, to: orch, text, project: PROJ, kind: "alert" });
    }
  }
  log(`\x1b[31mparked (${reason}) — ${waitFor}${evidence ? `\n  evidence: ${evidence}` : ""}\x1b[0m`);
  // The alarm for "the bus is stuck" cannot itself be a bus message, so a park also rings a bell
  // the operator can hear out of band — once per EPISODE (#13949): a window-lift retry that
  // re-parks is the same silence continuing, not a new one starting.
  if (!renewed) notifyOperator(`Trantor: ${SESSION} PARKED (${reason})`,
    `${undelivered} message(s) held — ${waitFor}`);
  // #7749: parked is a first-class phase — the file and the peer row both say so, so an
  // orchestrator stops confusing a quota-held seat with a working or a dead one.
  writeTurnState(PERSONA, PROJ, { phase: "parked", since: Date.now() });
  await registerStatus(`parked (${reason})${parkState.continuation?.summary ? ` · ${parkState.continuation.summary}` : ""}`, { phase: "parked", phaseSince: Date.now() });
  // #9778: a parked seat is done working for now — its recorded containers go down with it.
  await janitorStop(`seat parked (${reason})`);
  return until;
}

function persistPark() { saveSeat({ park: parkState }); }

const quotaSeat = () => ({ provider: cachedAccountIdentity.provider, subject: cachedAccountIdentity.subject, machine: MACHINE_LABEL });

async function refreshQuotaPark(holdsWork) {
  const { park, retry, why } = await reviewQuotaPark(parkState, { readBalances: balanceRows, ...quotaSeat() });
  if (parkState && !park) {
    if (!retry || !holdsWork) { await unpark(why); return true; }
    log(`still parked (${parkState.reason}), one attempt: ${why}`);
    parkState = retry;
    persistPark();
    return true;
  }
  if (park !== parkState) { parkState = park; persistPark(); }
  return false;
}

/// The one place a park receipt leaves this runner. Status 0 means the outbox keeps it and sends it later.
const sendParkReceipt = payload => outbox.post({ from: SESSION, project: PROJ, ...payload });

// Receipts the hub refused; they are sent again while the park lasts.
let unansweredContracts = [];
async function answerParkedContracts(messages, heldMessages) {
  const due = [...unansweredContracts, ...messages.flatMap(owedRows)];
  unansweredContracts = [];
  for (const message of due) {
    const receipt = parkReceipt(parkState, message, SESSION, heldMessages.some(m => m.id === message.id), Date.now(), REVIVE_COMMAND);
    if (!receipt) continue;
    const { status, json } = await sendParkReceipt(receipt.payload);
    if (status >= 400) {
      log(`park receipt for #${message.id} refused: ${json?.error || `status ${status}`}`);
      unansweredContracts.push(message);
      continue;
    }
    parkState = recordParkReceipt(parkState, receipt.key);
    persistPark();
  }
}

// One decision per park episode, persisted before executing so a failed command cannot loop.
async function continueExhaustedCard(messages) {
  if (DRIVER === "agy") return null; // Keep a Google quota park on its own login; never rotate accounts.
  if (!sessionCard || parkState?.reason !== "exhausted" || parkState.continuation) return null;
  const card = sessionCard;
  let decision = { branch: "none", command: "", args: [], reason: "no headroom anywhere" };
  let mode = "developer";
  try {
    const [capacity, telemetry, policy, bound] = await Promise.all([
      api("/capacity"), api(`/telemetry/attempts?project=${encodeURIComponent(PROJ)}&limit=1000`).catch(() => ({ attempts: [] })),
      api(`/projects/${encodeURIComponent(PROJ)}/git-policy`).catch(() => ({ mode: "developer" })), api(`/card?project=${encodeURIComponent(PROJ)}&id=${card}`),
    ]);
    if (bound.task?.assignee !== SESSION) return null;
    mode = policy.mode;
    decision = chooseQuotaContinuation({ seat: { persona: PERSONA, agent: AGENT, provider: cachedAccountIdentity.provider,
      subject: cachedAccountIdentity.subject, model: MODEL, machine: MACHINE_LABEL, project: PROJ,
      difficulty: bound.task.difficulty, taskKind: bound.task.taskKind }, capacity,
      fitness: aggregateFitness(telemetry.attempts || []), config: machineConfig, capabilities: loadQuotaCapabilities() });
  } catch (error) { decision.reason += ` (capacity unavailable: ${redactKeys(error.message)})`; }
  const record = { ...decision, card, status: "planned", at: Date.now() };
  const persist = () => {
    parkState.continuation = record;
    persistPark();
  };
  persist();
  let result = null;
  if (decision.branch !== "none" && mayAct("auto-swap", PROJ, { mode })) {
    try {
      result = await runCrewCommand(decision.args, { cwd: DIR, env: { ...process.env, RELAY_PROJECT: PROJ, RELAY_SESSION: SESSION } });
      record.status = "moved";
      record.to = result.to;
      record.moved = result.moved;
    } catch (error) { record.status = "failed"; record.error = redactKeys(error.message); }
  } else record.status = decision.branch === "none" ? "parked" : "suggested";
  const reset = parkState.until < Number.MAX_SAFE_INTEGER ? new Date(parkState.until).toISOString() : "unknown reset";
  record.summary = record.status === "moved"
    ? `#${card} moved from ${PERSONA} to ${record.to} on ${decision.machine}: ${decision.reason}; ${PERSONA} resumes idle at ${reset}`
    : decision.branch === "none" ? `#${card}: ${decision.reason}; resumes at ${reset}`
      : `#${card}: ${decision.reason}; ${record.error ? `swap failed: ${record.error}; ` : "auto-swap off; "}run ${decision.command}`;
  persist();
  await api("/task/update", { id: card, by: SESSION, note: record.summary }).catch(() => {});
  const to = await orchestratorTarget(messages);
  if (to && to !== SESSION) await outbox.post({ from: SESSION, to, project: PROJ, kind: "alert", text: record.summary });
  await registerStatus(`parked (exhausted) · ${record.summary}`, { phase: "parked", phaseSince: parkState.ts, card: record.status === "moved" ? 0 : card });
  return result;
}

// #7914: the park is over — because a waking direct message asked for a turn now, or because one landed.
// The record goes with it, and the announce latch reopens so the NEXT park is heard too (a latch
// that never reopens turns a repeating park into one message and then silence).
// #13949: the END is an event too, once — one "recovered" each to the room and the orchestrator.
async function unpark(why, contractMessages = []) {
  if (!parkState) return;
  const { reason, ts } = parkState;
  const parkedOrch = parkAlertTarget;
  log(`\x1b[33mpark ended (${reason}) — ${why}\x1b[0m`);
  parkState = null;
  parkAnnounced = false;
  parkAlertTarget = "";
  persistPark();
  const durMs = Date.now() - (Number(ts) || Date.now());
  const dur = durMs >= 120_000 ? `${Math.round(durMs / 60_000)}m` : `${Math.max(1, Math.round(durMs / 1000))}s`;
  const text = `✅ ${SESSION} recovered — ${reason} park over after ${dur} (${why})`;
  await outbox.post({ from: SESSION, to: "all", text, project: PROJ, kind: "status" });
  const orch = parkedOrch || await orchestratorTarget(contractMessages);
  if (orch && orch !== SESSION) await outbox.post({ from: SESSION, to: orch, text, project: PROJ, kind: "alert" });
  parkRecovered = true;
}

/**
 * Reach the operator on a channel independent of the bus, the hub and any session. Best-effort,
 * never fatal; TRANTOR_NO_DESKTOP_NOTIFY=1 silences it for headless boxes and test runs.
 */
function notifyOperator(title, body) {
  if (process.env.TRANTOR_NO_DESKTOP_NOTIFY === "1") return;
  try {
    // Always leave a durable trace first: a notification can be missed or suppressed, a file cannot.
    // This is what `trantor doctor` reads, so the escalation survives a machine nobody was sitting at.
    const alertsPath = join(homedir(), ".agent-bus", "alerts.jsonl");
    appendFileSync(alertsPath, `${JSON.stringify({ ts: Date.now(), session: SESSION, title, body })}\n`);
  } catch {}
  try {
    if (process.platform === "darwin") {
      // osascript is present on every mac; no dependency to install and nothing to keep running.
      const esc = (s) => String(s).replace(/["\\]/g, "\\$&");
      spawnSync("osascript", ["-e", `display notification "${esc(body)}" with title "${esc(title)}"`],
        { timeout: 5000, stdio: "ignore" });
    }
  } catch {}
}

// The seat's own balance rows, for the #6131 read: a stalled turn that printed nothing on a seat
// whose plan is spent is exhaustion, not a crash. Bounded and best-effort — a slow provider API
// must never hold up the failure path, and an unreachable one just leaves the reason as it was.
async function balanceRows() {
  try {
    const { fetchBalances } = await import("../lib/balances.mjs");
    // Same key sources the crew itself uses: QWEN_API_KEY (and most others) live in
    // ~/.agent-bus/.env, not in the runner's inherited environment — reading bare process.env
    // here would report "no key" and quietly leave every silent turn classified as a crash.
    const { resolveKeys, keyFiles } = await import("../lib/provider-keys.mjs");
    return await Promise.race([
      fetchBalances(resolveKeys(process.env, keyFiles(), resolveSecrets(process.env)), { only: [cachedAccountIdentity.provider], agyModel: DRIVER === "agy" ? MODEL : undefined }),
      new Promise((r) => setTimeout(() => r([]), 4000)),
    ]);
  } catch { return []; }
}

// Identity refresh runs outside presence: keychain lookups must not scale with beat frequency.
const ACCOUNT_IDENTITY_REFRESH_MS = 5 * 60_000;
let cachedAccountIdentity;
function refreshAccountIdentity() {
  cachedAccountIdentity = runnerAccountIdentity({ harness: DRIVER === "agy" ? DRIVER : AGENT, model: MODEL,
    env: resolveKeys(process.env, [cli.env, join(homedir(), ".agent-bus", ".env")].filter(Boolean), resolveSecrets(process.env)) });
}
refreshAccountIdentity();
setInterval(refreshAccountIdentity, ACCOUNT_IDENTITY_REFRESH_MS).unref();

// ---- activity truth (#5965): the RUNNER is the source for this seat ----------------
// The runner reports `working · <trigger>` at start and `idle` on a clean landing, bounded to 5s.
// #7749: the live phase + its start ride the same call, so /peers answers what the seat does NOW.
// The detached watchdog repeats the working payload every 30s: runTurn blocks this event loop.
const PRESENCE_MS = Math.max(100, Number(process.env.RUNNER_PRESENCE_MS) || 30_000);
async function registerStatus(status, extra = {}) {
  if (extra.phase === "working") {
    lastTurnStartedAt = Number(extra.phaseSince) || Date.now();
    turnlessAlertKey = "";
  }
  const url = HUB + "/register";
  const payload = { session: SESSION, project: PROJ, status, persona: PERSONA, agent: AGENT, llm: AGENT, model: MODEL, ...extra };
  payload.machine = MACHINE_LABEL;
  payload.runnerId = process.env.CREW_RUNNER_ID || "";
  payload.accountIdentity = cachedAccountIdentity;
  payload.adapterVersion = CREW_ADAPTER_VERSION;
  payload.role = ROLE;
  const body = JSON.stringify(payload);
  try {
    const opts = { method: "POST", headers: { "content-type": "application/json", connection: "close" }, body };
    await fetch(url, { ...opts, headers: { ...opts.headers, ...signedHeaders(identity, url, opts) }, signal: AbortSignal.timeout(5000) });
  } catch {}
}

// ---- telling the ASSIGNER, mechanically ------------------------------------
// Whoever sent the wake is told directly what became of it: a direct message wakes, a broadcast
// does not, and a seat that finished silently left the orchestrator blind.
const outbox = createOutbox({
  dir: join(homedir(), ".agent-bus", `outbox-${PERSONA}-${PROJ}`), send: payload => api("/send", payload, true), log,
  knowsIds: async () => (await api("/health")).sendIds === true,
});
/// `done`: the turn that answered these messages is over for good. A keyed message comes from the checks after such a turn.
async function notifyAssigners(pairs, text, max = 280, key = "", done = !!key) {
  const unsent = [];
  text = quoteOrder(redactKeys(text));   // #5869: the "asked" excerpt quotes the wake message — keys stay off the bus
  const seen = new Set();
  for (const { from: f, id, ids = [] } of pairs) {
    // `hub:*` senders are the hub's own pseudo-ids (hub:duty, the overseer), not sessions: nothing
    // is ever on the other end reading. Acking one goes undelivered, escalates back to duty, and
    // wakes this seat again — every overseer-woken turn loops. Found by the duty agent within
    // minutes of 0.17.85 shipping, which is the bus doing its job.
    if (!f || f === "all" || f === SESSION || f.startsWith("hub:") || seen.has(f)) continue;
    seen.add(f);
    // `re` threads this outcome to the exact contract it answers, so the sender's ledger closes the
    // right one instead of guessing from timing.
    const payload = { from: SESSION, to: f, text: text.slice(0, max), project: PROJ, kind: "receipt" };
    if (id) payload.re = id;
    if (done) payload.done = true;
    if (ids.length > 1) payload.covers = ids;   // the older messages of the same turn
    if (key) payload.key = `${key}:${f}`;   // #17851: sent twice with one key is one message
    // A keyed message is kept and repeated by its own caller (lib/seat-checks/loop.mjs).
    const { status, json: ack } = key ? await api("/send", payload, true).catch(() => ({ status: 0, json: null })) : await outbox.post(payload);
    if (!(status >= 200 && status < 300)) unsent.push({ from: f, status, error: ack?.error });
  }
  if (seen.size) log(`reported outcome to ${[...seen].join(", ")}`);
  return unsent;
}

// #7759: bus activity is work. The hub's unified log already records sends and card moves/notes
// with the actor (`by`), and GET /events filters by it — so the runner can see, with no new
// endpoint, that the seat answered on the bus even when it printed nothing and touched no file.
// Fail-open: an unreachable or older hub yields "no activity", the pre-fix behaviour.
async function latestBusEventId() {
  try { const r = await api("/events?limit=1"); return Number(r?.latest) || 0; } catch { return null; }
}
// #11860: this seat's direct messages since `seq`, to tell a reply to the assigner from silence.
async function busMessagesSince(seq) {
  if (seq === null) return [];
  try {
    const r = await api(`/events?by=${encodeURIComponent(SESSION)}&since=${seq}&limit=500`);
    return Array.isArray(r?.events) ? r.events.filter(e => e?.type === "message") : [];
  } catch { return []; }
}
async function busActivitySince(seq) {
  if (seq === null) return false;   // without a starting point the seat's old events would count as this turn's
  try {
    const r = await api(`/events?by=${encodeURIComponent(SESSION)}&since=${seq}&limit=500`);
    return Array.isArray(r?.events) && r.events.some(e => Number(e?.id) > seq);
  } catch { return false; }
}

async function reportHealthy() {
  const saidParkRecovered = parkRecovered;
  parkRecovered = false;             // #13949: consumed whether used or not — never a stale skip
  if (consecFails === 0) return;        // already healthy — don't spam
  consecFails = 0;
  // Recovery is a change too, so the next failure is news again — a park included.
  announced = "";
  parkAnnounced = false;
  parkAlertTarget = "";
  await api("/register", { session: SESSION, project: PROJ, status: `active in ${PROJ}`, persona: PERSONA, agent: AGENT, llm: AGENT, model: MODEL, kind: "agent", adapterVersion: CREW_ADAPTER_VERSION }).catch(() => {});
  // #13949: a landing that ended a park already said "recovered" once, with the reason and the
  // duration — the ladder's echo would be the second recovery message for one event.
  if (!saidParkRecovered) await api("/send", { from: SESSION, to: "all", text: `✅ ${SESSION} recovered`, project: PROJ, kind: "status" }).catch(() => {});
  cmuxStatus("ok", "#14b8a6", "check"); herdrAgent("idle");
}

// ---- Trantor State Phase 2a — the flagged path (TDD §4.1, §4.6, §7.3) -----------------------
// Off by default — off means the transcript path runs unchanged. #7159: the flags resolve through
// the one place (lib/state/flags.mjs), launcher env first and ~/.agent-bus/.env filling the rest;
// resolved values are applied fill-only to process.env so downstream reads (runGate's GATE) agree.
const stateFlags = resolveStateFlags();
for (const [name, flag] of Object.entries(stateFlags)) {
  if (flag.value && process.env[name] === undefined) process.env[name] = flag.value;
}
// TRANTOR_STATE=0 is the master kill switch (#12070): it beats an ASSEMBLE=1 from any layer.
const STATE_FLAG_ON = stateFeatureOn(STATE_ENV, stateFlags, ["1"]);
const STATE_SCHEMA_FILE = join(homedir(), ".agent-bus", `state-schema-${PERSONA}-${PROJ}.json`);
const STATE_MODE = (() => {
  if (!STATE_FLAG_ON) return false;
  if (AGENT !== "claude") { log(`${STATE_ENV}=1 but this seat is '${AGENT}' — state mode is claude-only (TDD §7.3); staying on the transcript path`); return false; }
  if (DRIVER !== "claude") return false;
  const probe = hasJsonSchemaFlag((bin, args) => spawnSync(bin, args, { encoding: "utf8", timeout: 20000 }));
  if (!probe) { log(`\x1b[33m${STATE_ENV}=1 but this claude CLI has no --json-schema — state mode stays OFF (TDD §6)\x1b[0m`); return false; }
  try {
    mkdirSync(join(homedir(), ".agent-bus"), { recursive: true, mode: 0o700 });
    writeFileSync(STATE_SCHEMA_FILE, JSON.stringify(TURN_RESULT_SCHEMA), { mode: 0o600 });
  } catch (e) { log(`\x1b[33mstate mode OFF — could not write ${STATE_SCHEMA_FILE}: ${e.message}\x1b[0m`); return false; }
  // #7060: the checks above prove CONFIGURATION, not the prompt, so say "armed" and name the one
  // thing that engages it; each turn then reports which path it took.
  log(`\x1b[36mTrantor State: ASSEMBLE armed for this seat (${STATE_ENV}=${stateFlags[STATE_ENV].value} via ${stateFlags[STATE_ENV].layer}; schema ${STATE_SCHEMA_FILE})\x1b[0m`);
  log(`\x1b[36m  a turn is assembled only when a wake ASSIGNS it a card — the kickoff and every pulse run the transcript path, and each turn says which one it took\x1b[0m`);
  return true;
})();

// #7060: the one place a turn decides whether it is a state step and the one place a skip is
// spoken. Speaks on CHANGE, not repetition; assembling a turn clears the memory so the next skip speaks.
let spokenStateSkip = null;
const stateSkip = (kind, card = 0) => {
  const why = stateSkipReason({ mode: STATE_MODE, kind, breakerTripped, card });
  if (STATE_MODE && why && why !== spokenStateSkip) log(`\x1b[33mTrantor State: this turn is NOT assembled — ${why}\x1b[0m`);
  spokenStateSkip = why;
  return why;
};

// The PREAMBLE, and it is the whole cost claim in one constant: the bytes before STATE_DELIM must
// be identical on every step or provider prefix caching never engages and the curve stays O(T).
// So it is computed ONCE, from things that do not vary per turn — no clock, no turn number, no
// wake text. Everything that changes rides in the state block, the card log, or the observation.
const STATE_PREAMBLE = `You are running on Trantor State. Your working memory for this card is the STATE block below — it is carried for you, so you do not have to re-read the conversation or the worktree to know where you are.

Answer with ONE JSON object matching the schema you were given: { "patch": Op[], "action": Action }.

  { "set":    { "field": "task"|"notes"|"ext.<key>", "value": ... } }
  { "add":    { "list": "done"|"in_flight"|"next"|"blockers", "item": { "id", "text", "paths"? } } }
  { "remove": { "list": ..., "id": ... } }
  { "move":   { "id": ..., "from": ..., "to": ... } }

action is exactly one of { "done": true } (the card is finished), { "ask": "<question>" }, or { "continue": true } (you did real work this step and are not finished).

Rules the harness enforces, so that you do not have to guess at them:
  · verify, files, cursor, rev, card and the counters are HARNESS-WRITTEN. A patch touching them is rejected.
  · An item may only reach "done" with evidence. Cite the files it rests on inline — "wire the promoter @lib/x.mjs,test/test-x.mjs" — and the harness runs the gate for you. A red gate hands you the failing assertion as your next observation; it does not mark your work done and it does not mark it failed.
  · Do the actual work with your own tools during this step. The patch describes what you did; it is not a plan.

${RULES}`;

// The card log the state block is read against (§4.1's `tail`). One board read per step, the same
// call hooks/lib/handoff.mjs already makes.
async function cardTail(card) {
  try {
    const r = await api(`/tasks?project=${encodeURIComponent(PROJ)}`);
    return renderCardTail(Array.isArray(r?.tasks) ? r.tasks : r, card);
  } catch { return ""; }
}

// The patch-outcome ledger the breaker reads back. Kept in memory for this runner AND appended to
// disk by the driver, because the breaker is a per-seat rolling window and a runner restart should
// not hand a misbehaving seat a clean slate it did not earn.
let patchLedger = [];
let breakerTripped = false;
let statePromotedHash;

// ---- the time box (#6134) --------------------------------------------------------------------
// TRANTOR_TURN_MAX_MS ends the CLI's process group at the box and runs ONE follow-up turn in the
// same session ("commit what is done, move the card, report") so a cut turn lands its work.
// #14847: SEAT_CLOCKS (TRANTOR_SEAT_TIMEOUTS) overrides these per seat; turnClocks keeps the env semantics.
const CLOCKS = turnClocks(SEAT_CLOCKS.override);
// runTurn reads the watchdog from env (its vm drills pin that shape), so a per-seat window lands there.
if (SEAT_CLOCKS.override.watchdogMs) process.env.TRANTOR_TURN_WATCHDOG_MS = String(CLOCKS.watchdogMs);
TURN_ROW_TAGS = {};
if (CONTRACT === "lean") TURN_ROW_TAGS.contract = "lean";
if (SEAT_CLOCKS.from) TURN_ROW_TAGS.clocks = { turnMaxMs: CLOCKS.turnMaxMs, ceilingMs: CLOCKS.ceilingMs, watchdogMs: CLOCKS.watchdogMs };
ATTEMPT_TAGS = { contract: CONTRACT,
  clockProfile: `turn=${CLOCKS.turnMaxMs};ceiling=${CLOCKS.ceilingMs};watchdog=${CLOCKS.watchdogMs}` };
const TURN_MAX_MS = CLOCKS.turnMaxMs;
// #7761: the box counts LIVENESS. At the deadline a turn that moved within the stall window is
// extended one step (half the box: +10m at the default) up to TRANTOR_TURN_CEILING_MS, the one
// knob (default 60m). A ceiling at or under the box disables extension; a silent turn still ends
// at the #7752 stall window, extended or not. The watchdog owns the clock — see turn-watchdog.mjs.
const TURN_CEILING_MS = CLOCKS.ceilingMs;
const TURN_EXTEND_MS = Math.ceil(TURN_MAX_MS / 2);
const TURN_EXTENSIONS_MAX = TURN_EXTEND_MS > 0 && TURN_CEILING_MS > TURN_MAX_MS
  ? Math.floor((TURN_CEILING_MS - TURN_MAX_MS) / TURN_EXTEND_MS) : 0;
const TIME_BOX_PROMPT = "your previous turn was cut at the time box; commit what is done, move the card with a note, report in one line";
let inFollowUp = false;
// #6289: whether the turn that just ended was CUT at the time box. The follow-up recursion
// overwrites it with its own state, so a caller reading it after the chain sees the state of the
// LAST turn — which is what decides whether a failed chain died to the box or to the API.
let lastTurnCut = false;
// #7752: whether the turn that just ended was a SILENT cut — the watchdog's stall marker (every
// liveness channel quiet for the whole window), not the box. Same overwrite semantics as
// lastTurnCut: the follow-up's own ending is what the ladder reads.
let lastTurnStalled = false;
// #7914: one row per CUT turn in the CURRENT chain — the evidence a time-box park owes the
// orchestrator (which turns died, their exit codes, how the sweep ended them). Any turn that was
// not cut empties it, so the rows always describe the chain that is parking and never a cut from
// an hour ago. TRANTOR_PARK_WINDOW_MS is how long that park lasts before the seat resumes itself.
let cutChain = [];
const PARK_WINDOW_MS = Math.max(0, Number(process.env.TRANTOR_PARK_WINDOW_MS || 15 * 60 * 1000));
// The card the CURRENT CLI session belongs to (#6134). 0 = the kickoff session, which belongs to
// no card, so the first contract that names one starts a session of its own.
let sessionCard = releaseState?.sessionCard || 0;
// #11559: per-card token accounting from the runner's own ledger (stdout usage lines, or the
// provider's session DB when the CLI prints none). A card that crosses its budget pauses — no
// further turn is bought for THAT card — until the card changes or the seat restarts, both of
// which reset the counter. The budget itself is an env knob, not a constant in the wall.
const CARD_TOKEN_BUDGET = burnCeiling();   // #13474: the ceiling counts tokens since the last commit
const BUDGET_RETRY_MS = Math.max(1000, Number(process.env.TRANTOR_BUDGET_RETRY_MS || 10 * 60 * 1000));   // a paused card's OWN redelivery pace, never other cards'
let cardTokens = releaseState?.cardTokens || 0;
let cardCommits = releaseState?.cardCommits || 0;   // #13474: commits made on the current contract
let cardStartedAt = releaseState?.cardStartedAt || 0;
let budgetStop = releaseState?.budgetStop || null;   // { card, tokens } once the card crossed
let budgetRetryAt = releaseState?.budgetRetryAt || 0;   // paces the paused card's OWN redeliveries
// #15653: while a held batch waits out budgetRetryAt, the card is probed this often so a move
// releases the SAME seat within a minute instead of at the next ten-minute redelivery.
const BUDGET_PROBE_MS = Math.max(1000, Number(process.env.TRANTOR_BUDGET_PROBE_MS || 60 * 1000));
let budgetProbeAt = 0;
/** The paused card as the hub has it: status plus the newest card event id (the move mark). */
async function pausedCardState(card) {
  const r = await api(`/card?project=${encodeURIComponent(PROJ)}&id=${card}`).catch(() => null);
  const events = Array.isArray(r?.events) ? r.events : [];
  return { status: String(r?.task?.status || ""), events, eventId: events.reduce((max, e) => Math.max(max, Number(e?.id) || 0), 0), ok: !!r };
}
/** #15653: stamp the pause with the card's state at that moment, so any LATER move is visible. */
async function markPause(stop) {
  if (!stop || (stop.eventId !== undefined && stop.eventId !== null)) return stop;
  const now = await pausedCardState(stop.card);
  return now.ok ? { ...stop, status: now.status, eventId: now.eventId } : stop;
}

// #11855: card context cap (decision in lib/context-cap.mjs). codex/kimi/claude resume one session
// per card with no compaction knob; a clean turn whose last step passed the cap earns one handoff
// note, and the card's next wake starts a fresh session pointed at it. opencode and dsh are exempt.
const CAPCFG = capConfig();
let capHandoffs = releaseState?.capHandoffs || {};   // { cardId: handoffs so far }
let capLogged = releaseState?.capLogged || {};       // { cardId: true } the exhausted note was posted
let capArmed = releaseState?.capArmed || null;       // { card, tokens }: that card's next wake goes fresh
let capFreshTurn = releaseState?.capFreshTurn || 0;  // TURN of the last fresh session start

// Last step's processed input from the harness's own record; null = unreadable, never trips.
function capStepProcessed(sinceMs) {
  const u = DRIVER === "codex" ? codexStepInput(join(homedir(), ".codex", "sessions"), sinceMs, TURN_DIR)
    : DRIVER === "kimi" ? kimiStepInput(join(homedir(), ".kimi-code", "sessions"), sid, sinceMs)
    : DRIVER === "claude" ? claudeStepInput(TRANSCRIPT_DIR, sinceMs)
    : null;
  return u ? processedInput(u) : null;
}

// #11559: the compaction block injected to opencode-family seats via OPENCODE_CONFIG_CONTENT (""
// injects nothing: TRANTOR_OC_COMPACTION=off or invalid JSON). opencode has no absolute-threshold
// knob — auto-compact fires at window − reserved (opencode.ai/config.json; calculateCeiling in
// core/src/session/compaction.ts) — so reserved is sized from the seat model's catalog window.
const OC_COMPACTION_WINDOW = contextWindow(MODEL);
const OC_COMPACTION = ocCompactionContent(process.env, OC_COMPACTION_WINDOW);
// #11854: plus every non-relay MCP server of the user's opencode config switched off for the seat.
// #14048: and the heavy-gate shim folder, which this runner puts on the seat's PATH, made readable.
const OC_USER_CONFIG = readOpencodeUserConfig();
const HEAVY_SHIM_DIR = join(import.meta.dirname, "heavy-gate-shim");
const OC_SEAT_CONFIG = seatConfigContent(OC_COMPACTION, seatMcpOverlay(OC_USER_CONFIG), seatPermissionOverlay(HEAVY_SHIM_DIR, OC_USER_CONFIG));

let sid = releaseState?.sid || runnerOption("resume");
// #6206: the watchdog is DETACHED, so a runner that dies without ending it leaves an orphan
// sleeping toward a false alarm against whatever runner comes next.
// Every exit path therefore kills it, and the stamp carries this runner's instance id so any
// survivor that outlives the kill still refuses to speak for a runner it never belonged to.
const RUNNER_ID = `${process.pid}.${Date.now()}`;
let WD_CHILD = null;
function killWatchdog() { if (WD_CHILD) { try { WD_CHILD.kill("SIGTERM"); } catch {} WD_CHILD = null; } }
process.on("exit", killWatchdog);
let cleaningAtStop = false;
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, async () => {
  if (cleaningAtStop) return;
  cleaningAtStop = true;
  const deadline = setTimeout(() => process.exit(signal === "SIGINT" ? 130 : 143), 8000);
  try {
    await cleanFinishedSeat({ project: PROJ, seat: PERSONA, worktree: TURN_DIR, card: sessionCard,
      lastRoundStartedAt: lastTurnStartedAt, nextContract: true, log });
    finishCardSimulators({ fs: { readFileSync, writeFileSync, renameSync }, home: homedir(),
      exec: (file, args) => spawnSync(file, args, { encoding: "utf8", timeout: 2000 }) },
    { project: PROJ, seat: PERSONA, card: sessionCard || undefined });
  } catch (error) { log(`stop cleanup deferred: ${error.message}`); }
  finally { clearTimeout(deadline); process.exit(signal === "SIGINT" ? 130 : 143); }
});

// #6969: `opts.state` is the ONLY way this function behaves differently, and it is set from one
// place (stateTurn). With it unset every line below is the path that shipped before Phase 2a.
let lastEnvelope = "";
function spawnSeat(shell, options) {
  try {
    const plan = seatMemoryPlan(machineConfig, DRIVER, MODEL);
    if (plan && !readFileSync("/sys/fs/cgroup/cgroup.controllers", "utf8").split(/\s+/).includes("memory")) {
      throw new Error("Seat memory isolation requires the cgroup v2 memory controller");
    }
    return runSeatTurnSync(shell, options, plan, `${ERRF}.scope-started`, SESSION);
  } catch (error) {
    return { status: 1, memoryFailure: { reason: "memory-isolation", evidence: error.message } };
  }
}

async function runTurn(prompt, isFirst, trigger = "kickoff", opts = {}) {
  startSeatOutputRound({ project: PROJ, seat: PERSONA });
  runTurn.quotaRows = null;
  TURN++; banner(trigger);
  lastEnvelope = "";
  lastPermissionReject = null;
  const t0 = Date.now();
  // A fresh session must not resume the old one's id: `first` is chosen by isFirst OR a missing
  // sid, so a stale sid would quietly resume the session this turn exists to leave behind.
  // #11855: the min-steps guard counts from the last fresh start; a state step never resets it.
  if (isFirst) {
    sid = "";
    if (DRIVER === "claude" && !opts.state) sid = randomUUID();
    if (!opts.state) capFreshTurn = TURN;
  }
  // #5965 — TURN START. The hub peer row is where the app reads activity from, and the runner is
  // the only one who knows a turn is starting, so say so before the CLI spawn (awaited: the spawn
  // below blocks the loop, an unawaited fetch would not leave the machine until the turn ended).
  await registerStatus(`working · ${trigger}`, { phase: "working", phaseSince: t0 });
  // #7749: the same boundary on disk — the watchdog refreshes lastBytesAt/lastTranscriptAt while
  // the turn runs, so a live reader sees the turn advance without waiting for its end.
  writeTurnState(PERSONA, PROJ, { turn: TURN, phase: "working", runnerDir: DIR, since: t0, card: sessionCard || 0, lastBytesAt: t0, lastTranscriptAt: 0, fault: "", turnless: null, alertDelivery: "" });
  const pf = join(homedir(), ".agent-bus", `turn-${PERSONA}-${PROJ}.txt`);
  appendFileSync(pf, "", { flag: "w" }); // truncate
  appendFileSync(pf, prompt);
  if (IN_SEAT_WORKTREE) {
    const author = applySeatCommitAuthor(TURN_DIR, projectCommitAuthor(PROJ));
    if (!author.ok) log(`seat commit author not applied: ${author.reason}`);
  }
  // #5868: where HEAD stood when the turn began. A turn that moved it shipped real work, and an
  // exit-0 turn with real output must never be re-labelled "auth" by the #5405 escalation — the
  // qwen specimen committed aa3c340 while its captured stream still tripped the auth regex.
  const headBefore = gitOut(["rev-parse", "HEAD"], TURN_DIR);
  // #7759: the worktree snapshot the turn is judged against at its end — porcelain covers edits
  // AND new untracked files, which a HEAD-only comparison misses.
  const statusBefore = gitOut(["status", "--porcelain"], TURN_DIR);
  // #10197: the card status snapshot the turn is judged against at its end — a move to
  // testing/done under the turn is delivery even without a commit. null = the hub read failed:
  // the delivery check stands down rather than claim no-delivery on a transport error.
  let cardStatusBefore = null, cardLogBefore = [], cardHistoryBefore = null, cardDifficulty = "", cardKind = "";
  if (!opts.state && sessionCard > 0) {
    try {
      const { task } = await api(`/card?project=${encodeURIComponent(PROJ)}&id=${sessionCard}`);
      cardStatusBefore = task ? String(task.status || "") : null;
      cardLogBefore = task?.log || [];
      cardHistoryBefore = task ? task.history || [] : null;
      opts.attemptRevision = task ? task.revision ?? task.cardRevision ?? 0 : undefined;
      cardDifficulty = task?.difficulty || "";
      cardKind = task?.kind || task?.taskKind || task?.task_kind || "";
    } catch { cardStatusBefore = null; }
  }
  // #9778: the docker snapshot the turn is judged against — containers the CLI spawns are recorded
  // against the seat's card at turn end, then stopped when the card closes or the seat parks.
  const dockerBefore = listContainers();
  // #7759: the bus event cursor the turn is judged against — anything the seat posts after this
  // (relay_send, a card move or note) is bus activity, which counts as work.
  const busSeqBefore = await latestBusEventId();
  // #6154: a pinned seat with no sid yet resumes as FRESH — the guard below fails open, because
  // a resume without an id must fall back to a new session, never to `next`'s bare resume shape.
  let cmd = isFirst || ((cli.sid || cli.pinned || DRIVER === "agy") && !sid)
    ? (sid && cli.firstById ? cli.firstById : cli.first)
    : (runnerOption("resume") && sid && cli.nextById ? cli.nextById : cli.next);
  // The flagged row (TDD §4.6). `{S}` exists only in `stateNext`, so the replaceAll below is a
  // no-op on every other path — which is what "flag off = byte-identical" has to mean.
  if (opts.state && cli.stateNext) cmd = cli.stateNext;
  // Effort follows the bound card's difficulty each turn; kickoff, pulse and unreadable cards keep the launch effort.
  const turnEffort = effortForTurn({ agent: DRIVER, model: MODEL, launchEffort: EFFORT, cardDifficulty });
  const mfrag = (MODEL && cli.mflag ? `${cli.mflag}${MODEL}` : "") + turnEffort.flag;
  cmd = cmd.replaceAll("{M}", mfrag).replaceAll("{P}", pf).replaceAll("{SID}", sid).replaceAll("{DIR}", TURN_DIR)
    .replaceAll("{S}", STATE_SCHEMA_FILE)
    .replaceAll("{R}", () => codexRelayFlags({ persona: PERSONA, session: SESSION, project: PROJ, hub: HUB }) + codexSeatProfileFlags())
    .replaceAll("{C}", () => claudeSeatProfileFlags({ root: join(import.meta.dirname, ".."), dir: TURN_DIR }));
  // PRECEDENCE: each file is PREPENDED, so the list is iterated in written order, highest priority
  // first: per-seat > crew (~/.agent-bus/.env) > CLI fallback. test-crew-env.mjs runs the real shell.
  const envs = [SEAT_ENV_FILE, join(homedir(), ".agent-bus", ".env"), cli.env].filter(f => f && existsSync(f));
  // #6393: the store's keys ride the spawn env under shadow names and the shell re-exports them
  // AFTER the sources ran, so the keychain wins over a stale .env line and no file is ever copied.
  const secrets = resolveSecrets(process.env);
  // #13923: the instance stamp rides the turn shell so the CLI's own MCP server (relay_board mine)
  // fences inherited assignments with the SAME clock the runner's own-card resolution uses.
  // Inbox hooks and MCP also use it: mail arriving during CLI startup belongs to this runner.
  const bootStamp = `export TRANTOR_SEAT_BOOT_TS=${BOOT_TS}\n`;
  cmd = withEnvFiles(withSecretExports(seatSignalPrefix(TURN_DIR) + bootStamp + cmd, Object.keys(secrets)), envs);
  log(`turn starting (${isFirst ? "fresh session" : "resume"})${MODEL ? ` · model=${MODEL}` : ""}`);
  // #7777: the one effort line — which effort parameters were set, or that the model is uncatalogued.
  if (turnEffort.changed) log(`effort: ${turnEffort.effort.difficulty} for #${sessionCard} (launch ${EFFORT?.difficulty || "none"}) — ${turnEffort.text}`);
  else if (EFFORT && EFFORT_FLAG.text) log(EFFORT_FLAG.text);
  // #11559: the one compaction line — only where the block actually rides the spawn.
  if (cli.pinned && OC_COMPACTION) log(ocCompactionLogLine(OC_COMPACTION_WINDOW));
  cmuxStatus("building", "#4a90d9", "hammer", { priority: 50 }); herdrAgent("working");
  // inherit stdio so the window shows the agent working live. Both streams land in ERRF via
  // lib/redact.mjs (#5869, redacted bytes only) — sid/resume lines included, so the sid is parsed
  // from the captured text, never from a stdout pipe.
  try { appendFileSync(ERRF, "", { flag: "w" }); } catch {}   // truncate
  lastEmptyOutput = false;
  const SCRUB = `node ${join(import.meta.dirname, "..", "lib", "redact.mjs")}`;
  // §4.6 names a real cost of `--output-format json`: the seat's window would print a JSON blob
  // instead of prose, and the operator watches that window. So on a state step stdout goes to a
  // file and the runner prints the result line and the cost line itself. stderr still streams to
  // the window through the process substitution below, unchanged.
  const ENVF = join(homedir(), ".agent-bus", `envelope-${PERSONA}-${PROJ}.json`);
  if (opts.state) { try { unlinkSync(ENVF); } catch {} }
  // #14214: the CLI's streams go to process substitutions, NEVER a pipeline — a pipeline member
  // lives until EOF, so a grandchild the CLI left behind keeps the turn open past the CLI's exit.
  // A procsub is waited on by no one: the job exits with the CLI's script, and reapTurnGroup
  // below reaps whatever still holds the scrubbers' fds.
  const inner = opts.state
    ? `${cmd} > ${ENVF}`
    : `${cmd} > >(${SCRUB} --tee ${ERRF})`;
  // #5684: runTurn is spawnSync, so a DETACHED watchdog (stamp-armed) watches the turn and sends
  // ONE stall report, never a kill. #6206: floor 10 min, never derived from TRANTOR_TURN_MAX_MS.
  const WD_MS = Number(process.env.TRANTOR_TURN_WATCHDOG_MS) || 10 * 60 * 1000;
  const STAMPF = join(homedir(), ".agent-bus", `turnstamp-${PERSONA}-${PROJ}.json`);
  const HEAVY_WAIT_DIR = join(homedir(), ".agent-bus", `heavy-gate-wait-${PERSONA}-${PROJ}`);
  rmSync(HEAVY_WAIT_DIR, { recursive: true, force: true });
  // #6206: the CLI's transcript dir (a missing dir is a quiet channel), exported so a drill's fake
  // CLI can write lines the watchdog sees. CUTF is written by the shell's time box: cut, not crashed.
  const CUTF = join(homedir(), ".agent-bus", `turncut-${PERSONA}-${PROJ}`);
  try { unlinkSync(CUTF); } catch {}
  // #7752: written by the watchdog's kill mode when EVERY liveness channel has been quiet for
  // the whole window; the box sweeps on the marker, so a silent turn ends at the stall window
  // instead of burning the box. Unlinked at turn start and again with the cut cleanup.
  const STALLF = join(homedir(), ".agent-bus", `turnstall-${PERSONA}-${PROJ}`);
  try { unlinkSync(STALLF); } catch {}
  // #7761: the watchdog writes the extended deadline (epoch seconds) here for the shell box to
  // re-read, and one row per extension to EXTF for the ledger. Both unlinked at turn start.
  const DEADLINEF = join(homedir(), ".agent-bus", `turndeadline-${PERSONA}-${PROJ}`);
  const EXTF = join(homedir(), ".agent-bus", `turnext-${PERSONA}-${PROJ}`);
  try { unlinkSync(DEADLINEF); } catch {}
  try { unlinkSync(EXTF); } catch {}
  const boxPlan = TURN_MAX_MS ? {
    maxMs: TURN_MAX_MS, extendMs: TURN_EXTEND_MS, ceilingMs: TURN_CEILING_MS, extensionsMax: TURN_EXTENSIONS_MAX,
    deadlineFile: DEADLINEF, extFile: EXTF, card: sessionCard || 0,
    assigners: (opts.assigners || []).map(a => ({ from: a.from, id: a.id })),
  } : undefined;
  // Touched by the stderr scrubber as its LAST act (the shell below); node waits for it after
  // spawnSync before reading ERRF — see the drain note at the spawnSync call.
  const DRAINF = join(homedir(), ".agent-bus", `turndrain-${PERSONA}-${PROJ}`);
  try { unlinkSync(DRAINF); } catch {}
  try {
    const activity = cli.pinned || ["kimi", "claude"].includes(AGENT) ? {
      kind: cli.pinned ? "opencode" : AGENT, sid, db: OC_DB, workDir: TURN_DIR,
      home: homedir(), startedAt: t0, transcriptDir: TRANSCRIPT_DIR,
    } : undefined;
    const presencePayload = { session: SESSION, project: PROJ, status: `working · ${trigger}`, persona: PERSONA,
      agent: AGENT, llm: AGENT, model: MODEL, kind: "agent", phase: "working", phaseSince: t0, card: sessionCard || 0 };
    presencePayload.machine = MACHINE_LABEL;
    presencePayload.runnerId = process.env.CREW_RUNNER_ID || "";
    presencePayload.accountIdentity = cachedAccountIdentity;
    presencePayload.adapterVersion = CREW_ADAPTER_VERSION;
    presencePayload.role = ROLE;
    writeFileSync(STAMPF, JSON.stringify({ turn: TURN, startedAt: Date.now(), runner: RUNNER_ID, box: boxPlan, activity,
      orchestrator: opts.orchestrator || "",
      assigners: (opts.assigners || []).map(a => ({ from: a.from, id: a.id })),
      presence: { intervalMs: PRESENCE_MS, payload: presencePayload },
      worktree: { cwd: TURN_DIR, seat: PERSONA, project: PROJ, machine: presencePayload.machine } }));
    const wd = spawn(process.execPath, [join(import.meta.dirname, "turn-watchdog.mjs"), STAMPF, ERRF, String(WD_MS), SESSION, PROJ, HUB, TRANSCRIPT_DIR, TURN_DIR,
      // #7752: the stall marker only exists when a box does — with no box there is no sweep to
      // end the turn, so the watchdog stays report-only (reporting is the whole job, boxless).
      TURN_MAX_MS ? STALLF : "",
      // #7749: the turn-state file the watchdog refreshes mid-turn (lastBytesAt/lastTranscriptAt).
      join(homedir(), ".agent-bus", `turnstate-${PERSONA}-${PROJ}.json`), HEAVY_WAIT_DIR],
      { detached: true, stdio: "ignore" });
    WD_CHILD = wd;
    wd.unref();
  } catch {}
  // #6134: the box fires from INSIDE the shell, walking its own descendants bottom-up with `pgrep -P`
  // (setsid escapes a group signal, never its parent). The marker file tells node "cut", not "crashed".
  const sweep = `tree() { local p; for p in $(pgrep -P $1 2>/dev/null); do tree $p; done; echo $1; }
sweep() { local all n=0; all=$(tree $1); kill -TERM $all 2>/dev/null
  while [ $n -lt 30 ] && ps -o state= -p $(echo $all | tr ' ' ,) 2>/dev/null | grep -qv '^Z'; do sleep 0.1; n=$((n+1)); done
  kill -KILL $all $(tree $1) 2>/dev/null; }`;
  // #7742: the box must neither hold the sid capture pipe nor orphan its sleep on turn exit.
  // #7752: the box POLLS instead of one long sleep — the watchdog's stall marker (a silent
  // turn) breaks the loop at the stall window, the deadline breaks it at the full box, and only
  // the deadline path writes CUTF so the runner can tell the two cuts apart.
  const shellArg = value => "'" + String(value).replaceAll("'", "'\"'\"'") + "'";
  const snapshotCmd = [process.execPath, join(import.meta.dirname, "cut-snapshot.mjs"), TURN_DIR].map(shellArg).join(" ");
  const box = TURN_MAX_MS ? `
${sweep}
( trap 'kill "$sleeppid" 2>/dev/null; wait "$sleeppid" 2>/dev/null; exit 0' TERM
  deadline=$(( $(date +%s) + ${Math.ceil(TURN_MAX_MS / 1000)} ))
  while :; do
    kill -0 $job 2>/dev/null || exit 0
    kill -0 $PPID 2>/dev/null || break
    [ -f "${STALLF}" ] && break
    d=$(cat "${DEADLINEF}" 2>/dev/null); case "$d" in ""|*[!0-9]*) ;; *) deadline=$d;; esac
    [ "$(date +%s)" -ge "$deadline" ] && break
    sleep 1 & sleeppid=$!
    wait "$sleeppid"
  done
  reason=stall
  [ -f "${STALLF}" ] || reason=box
  ${snapshotCmd} "$reason" 2>> ${ERRF}
  kill -0 $job 2>/dev/null || exit 0
  # #18244: with the runner dead the turn still ends, unmarked. The marker is read by whichever runner
  # of this seat is up, so one written now would cut the next runner's turn.
  [ -f "${STALLF}" ] || ! kill -0 $PPID 2>/dev/null || : > ${CUTF}
  sweep $job
  exit 137
) >/dev/null 2>&1 & boxpid=$!` : "\nboxpid=";
  const backstop = TURN_MAX_MS ? `
${sweep}
backstop() {
  [ -n "$boxpid" ] && kill $boxpid 2>/dev/null
  ${snapshotCmd} box 2>> ${ERRF}
  ! kill -0 $PPID 2>/dev/null || : > ${CUTF}
  sweep $job
  exit 137
}
trap backstop TERM` : "";
  // #17965: only the box knows whether it cut the turn. A stall marker alone does not say so: the CLI
  // may end by itself before the box acts on it, and then its own exit code stands.
  const shell = `set -o pipefail
{ ${inner} ; } 2> >(${SCRUB} --tee2 ${ERRF}; : >> "${DRAINF}") &
job=$!${box}${backstop}
wait $job; turn_exit=$?
[ -f "${CUTF}" ] || [ -f "${STALLF}" ] || { [ -n "$boxpid" ] && kill $boxpid 2>/dev/null; }
[ -n "$boxpid" ] && { wait $boxpid 2>/dev/null; [ $? -eq 137 ] && turn_exit=137; }
exit $turn_exit`;
  // #14214, #17965: ends what the turn left once the CLI's exit ended it: its group (pgid == bash pid,
  // detached spawn) and whatever left the group but carries the turn's mark. TERM, then KILL, and the
  // report names what was ended. A turn that could not be listed still has its group killed.
  function reapTurnGroup(pgid, mark) {
    if (!pgid) return;
    const { stopped } = stopTreeSync({ group: pgid, mark, keep: keptAtTurnEnd });
    const left = stopped.filter(p => p.pid !== pgid).map(p => `${p.pid} ${p.command.slice(0, 80)}`);
    if (left.length) log(`\x1b[33mturn ended at the CLI's exit; reaping ${left.length} leftover process(es) of the turn: ${left.slice(0, 5).join("; ")}${left.length > 5 ? " …" : ""}\x1b[0m`);
  }
  const spawnOpts = {
    // detached: bash leads its own process group so the box can kill the CLI and everything it
    // spawned. stdin is /dev/null: a background group that reads the terminal stops on SIGTTIN.
    // #14214: stdout stays INHERITED — a piped stdout makes spawnSync wait for pipe EOF, which a
    // grandchild can hold open past the CLI's exit; the sid is parsed from ERRF instead.
    detached: true,
    cwd: TURN_DIR, encoding: "utf8", stdio: ["ignore", "inherit", "inherit"],
  };
  const spawnEnv = { ...seatBuildCacheEnv(process.env, PROJ), ...shadowEnv(secrets), RELAY_URL: HUB, RELAY_AGENT: AGENT, RELAY_SESSION: SESSION, RELAY_PROJECT: PROJ,
    // #6228: marks this env as belonging to PROJ, unlike a one-off RELAY_PROJECT override; crew.mjs's
    // `up` guard refuses to bring up another project's crew from a shell carrying this badge.
    TRANTOR_SEAT: PROJ,
    // A runner-managed seat must never hand itself a baton: the runner is its lifecycle manager,
    // so a handoff spawn would only leak an unmanaged interactive window.
    TRANTOR_NO_HANDOFF_SPAWN: "1", TRANTOR_NO_BATON_SPAWN: "1", TRANTOR_NO_FOCUS: "1",
    TRANTOR_HEAVY_GATE_WAIT_DIR: HEAVY_WAIT_DIR,
    TRANTOR_HEAVY_GATE_BUS_DIR: process.env.TRANTOR_HEAVY_GATE_BUS_DIR || join(homedir(), ".agent-bus"),
    TRANTOR_DOCKER_SEAT: `${PERSONA}:${PROJ}`,
    // Spelled out here, not HEAVY_SHIM_DIR: the turn drills run this function alone, without the module's constants (#14048).
    PATH: `${join(import.meta.dirname, "heavy-gate-shim", "apple")}:${join(import.meta.dirname, "heavy-gate-shim")}:${process.env.PATH || ""}`,
    // #6206: the seat's transcript dir — a real CLI ignores it, a drill's fake CLI writes
    // its transcript lines there so the watchdog sees the liveness a real claude shows.
    TRANTOR_TRANSCRIPT_DIR: TRANSCRIPT_DIR };
  // #11559: opencode only compacts when the context is FULL, which on big-limit models is far
  // past the point a seat card should reach. The merged-content injection arms compaction per
  // seat (schema: opencode.ai/config.json) without touching the operator's global config.
  if (cli.pinned && OC_SEAT_CONFIG) spawnEnv.OPENCODE_CONFIG_CONTENT = OC_SEAT_CONFIG;
  // #14889: and its global rules and skills come from the seat profile, not the operator's ~/.claude.
  if (cli.pinned) Object.assign(spawnEnv, opencodeSeatProfileEnv());
  const tree = markedEnv(spawnEnv, { turn: true });
  spawnOpts.env = tree.env;
  spawnOpts.maxBuffer = 16 * 1024 * 1024;
  const r = spawnSeat(shell, spawnOpts);
  runTurn.memoryFailure = r.memoryFailure || null;
  if (runTurn.memoryFailure) log(runTurn.memoryFailure.evidence);
  // A stall marker (#7752) outranks the box marker: a turn silent for the whole window is a stall
  // however the sweep found it. Heavy-gate waits move DEADLINEF instead of feeding a Node timeout.
  const boxed = existsSync(CUTF);
  const stallCut = existsSync(STALLF);
  const cut = !runTurn.memoryFailure && !!TURN_MAX_MS && (boxed || stallCut);
  // #7761: how far the watchdog moved the box, one EXTF row per extension. boxMs is the box the
  // turn actually had, so a ceiling cut reads as the ceiling, never as the 20-minute default.
  try { unlinkSync(DEADLINEF); } catch {}
  // DRAIN before classifying, never on a CUT turn (the sweep killed the scrubber, its marker never
  // comes). bash 3.2 `wait` skips process substitutions, so wait for DRAINF, bounded.
  if (!cut && !runTurn.memoryFailure) {
    const drainStart = Date.now();
    while (!existsSync(DRAINF) && Date.now() - drainStart < 3000) await new Promise(s => setTimeout(s, 50));
    if (!existsSync(DRAINF) && r.pid) {
      // #14214: TERM only this turn's scrubbers so their redacted carry reaches ERRF before KILL.
      const ps = spawnSync("ps", ["axo", "pid,pgid,command"], { encoding: "utf8", timeout: 500 });
      for (const line of String(ps.stdout || "").split("\n")) {
        const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
        if (!m || Number(m[2]) !== r.pid) continue;
        if (![`${SCRUB} --tee ${ERRF}`, `${SCRUB} --tee2 ${ERRF}`].includes(m[3])) continue;
        try { process.kill(Number(m[1]), "SIGTERM"); } catch {}
      }
      await new Promise(s => setTimeout(s, 500));
    }
  }
  try { unlinkSync(DRAINF); } catch {}
  reapTurnGroup(r.pid, tree.mark);       // #14214: the turn ended on the CLI's exit — no fd holder may keep the seat busy
  r.releaseMemoryScope?.();
  killWatchdog();                        // #6206: turn over — the watchdog dies NOW, it does not sleep on
  try { unlinkSync(STAMPF); } catch {}   // disarm any survivor: the stamp is gone
  // #14235: count extensions only after the watchdog is dead and disarmed, or it appends one more after this read and the assigner hears a notice the ledger lacks.
  let extensions = 0;
  try { extensions = readFileSync(EXTF, "utf8").split("\n").filter(Boolean).length; } catch {}
  const boxMs = TURN_MAX_MS + extensions * TURN_EXTEND_MS;
  try { unlinkSync(EXTF); } catch {}
  if (cut) {
    const saved = snapshotBeforeCut(TURN_DIR, stallCut ? "stall" : "box");
    if (!saved.ok) log(`cut WIP snapshot failed: ${saved.error}`);
    // Belt and braces after the shell's descendant sweep: anything still sharing the turn's group.
    if (r.pid) { try { process.kill(-r.pid, "SIGKILL"); } catch {} }
    try { unlinkSync(CUTF); } catch {}
    try { unlinkSync(STALLF); } catch {}
    if (stallCut) log(`\x1b[33mturn STALLED — no bytes on either stream and no transcript advance for ${Math.round(WD_MS / 60000)}m; ended at the stall window, not the ${Math.round(TURN_MAX_MS / 1000)}s box\x1b[0m`);
    else if (extensions) log(`\x1b[33mturn cut at the ${Math.round(boxMs / 1000)}s box after ${extensions} liveness extension(s) (ceiling ${Math.round(TURN_CEILING_MS / 1000)}s) — CLI and every descendant ended\x1b[0m`);
    else log(`\x1b[33mturn cut at the ${Math.round(TURN_MAX_MS / 1000)}s time box — CLI and every descendant ended\x1b[0m`);
  }
  lastTurnCut = cut;
  lastTurnStalled = cut && stallCut;
  if (cut) saveWipLogged("turn cut");
  // #7749: the cut boundary lands on disk and on the peer row BEFORE the follow-up turn overwrites
  // it — a reader sampling mid-chain sees what actually just happened, not a stale "working".
  if (cut) {
    writeTurnState(PERSONA, PROJ, { phase: stallCut ? "stalled" : "cut", since: Date.now() });
    await registerStatus(stallCut ? "stalled · no activity" : "cut at the time box", { phase: stallCut ? "stalled" : "cut", phaseSince: Date.now() });
  }
  // #5869: scrub AT REST, synchronously, before anything reads the file back. The explicit shell
  // wait above drains the live stderr scrubber first; this pass is defense in depth for redaction.
  try { writeFileSync(ERRF, redactKeys(readFileSync(ERRF, "utf8"))); } catch {}
  // #5868: classify only what the CLI itself said. The transcript replays the whole turn prompt
  // (rules, lessons, the wake text) — and those lines once classified healthy codex turns as
  // auth ("…is forbidden.") and exhausted ("retries burn quota"). Prompt lines are stripped
  // before anything downstream looks at the text.
  let printed = "";
  try { printed = readFileSync(ERRF, "utf8"); } catch {}
  // #19201: agy puts its whole answer on one JSON line, so its stream is read before the echo is stripped:
  // an answer that quoted the base sha or the worktree path was dropped whole, and the conversation id with it.
  const agyRecord = DRIVER === "agy" ? agyTurn(printed) : null;
  if (agyRecord?.sessionId) sid = agyRecord.sessionId;
  let ownOut = stripPromptEcho(agyRecord ? agyRecord.text : printed, readPromptText(pf));
  const spoken = agyRecord ? agyRecord.text : ownOut;
  lastErrText = ownOut.slice(-4000);
  if (opts.state) {
    try { lastEnvelope = redactKeys(readFileSync(ENVF, "utf8")); } catch { lastEnvelope = ""; }
    const env = parseEnvelope(lastEnvelope);
    if (env.turn) log(`state step: ${describeTurn(env.turn)} · ${costLine(env.cost)}`);
    else log(`\x1b[33mstate step: no TurnResult — ${env.error}\x1b[0m`);
  }
  // kimi prints its resume hint on stderr, so a stdout-only match never captured its sid
  if (cli.sid) { const all = [...`${r.stdout || ""}\n${ownOut}`.matchAll(new RegExp(cli.sid.source, "g"))]; if (all.length) sid = all.at(-1)[1]; }
  // #6154: the opencode family prints no sid on stdout — the id comes from opencode's own DB,
  // keyed by the worktree the session was created in. Fail-open: nothing found leaves sid empty,
  // and the next turn starts fresh rather than resuming whatever other project ran last.
  if (cli.pinned) { const found = ocSid(TURN_DIR); if (found) sid = found; }
  if (DRIVER === "codex") {
    const found = codexSessionId(join(homedir(), ".codex", "sessions"), TURN_DIR, t0);
    if (found) sid = found;
    log(`codex usage lookup: sid=${sid || "none"} cwd=${TURN_DIR} t0=${new Date(t0).toISOString()}`);
  }
  if (DRIVER === "gemini") {
    const found = geminiSessionId(join(homedir(), ".gemini"), TURN_DIR, t0);
    if (found) sid = found;
  }
  const realExit = r.status ?? 1;
  if (DRIVER === "kimi" && realExit !== 0) {
    const error = kimiTurnError(join(homedir(), ".kimi-code", "sessions"), sid, t0, Date.now(), TURN_DIR);
    if (error) {
      ownOut += `\n${redactKeys(error)}`;
      lastErrText = ownOut.slice(-4000);
    }
  }
  // A zero exit is not proof the turn ran (#5405): an exit-0 auth turn is FAILED when the CLI's own
  // output is short enough to be just the error (#5868). Telemetry keeps the real exit.
  let effExit = agyRecord?.error ? realExit || 1 : realExit;
  // #5868: a NEW commit since turn start is real work, and an exit-0 turn with real output is
  // never re-labelled auth — the qwen specimen exited 0 with a shipped commit (aa3c340) while a
  // short capture of echoed contract text tripped the regex.
  const headAfter = gitOut(["rev-parse", "HEAD"], TURN_DIR);
  const newCommit = !!headBefore && headAfter !== headBefore;
  // The other clean-exit traps ride the same table: a billing rejection (#9724), a sandbox rejection
  // at the tail (#9919/#13945) and a provider's refusal (#17918).
  const lifted = realExit === 0 ? cleanExitFailure(ownOut, newCommit) : null;
  if (lifted) {
    effExit = 1;
    if (lifted.reason === "permission-rejected") lastPermissionReject = { evidence: lifted.matched, tool: permissionTool(ownOut) || "unknown" };
    log(`\x1b[31mexit 0 but the turn output IS a failure — treating as FAILED (${lifted.reason}, "${lifted.matched}")\x1b[0m`);
  }
  // #5481: exit 0 with an empty ERRF (the TOTAL capture, both streams) is the null-completion trap,
  // judged on echo-stripped text (#5868). #6969: on a state step ERRF is stderr only, so silence is normal.
  // #19201: silence is a failure only when the turn left nothing either.
  let left = "";
  if (realExit === 0 && effExit === 0 && !spoken.trim() && !lastEnvelope.trim()) {
    let task = null;
    if (!cut && !newCommit && cardHistoryBefore) {
      try { ({ task } = await api(`/card?project=${encodeURIComponent(PROJ)}&id=${sessionCard}`)); } catch {}
    }
    if (!cut) left = leftBehind({ newCommit, card: sessionCard, session: SESSION, historyBefore: cardHistoryBefore, task,
      events: newCommit ? [] : await busMessagesSince(busSeqBefore), assigners: opts.assigners, seqBefore: busSeqBefore });
    if (left) log(`finished without a closing word: ${left}`);
    else {
      effExit = 1;
      lastEmptyOutput = true;
      log("\x1b[31mexit 0 but the turn produced NO output — treating as FAILED (empty-output)\x1b[0m");
    }
  }
  // #7759: the turn is HOLLOW when it exited 0 having neither changed the worktree (HEAD or
  // porcelain vs the turn-start snapshot, untracked included), said anything beyond CLI chrome,
  // nor posted to the bus. Computed LAST and only when the escalations above did not claim the
  // turn: an auth death or a null completion is never re-labelled empty (#7759, #5405, #5481).
  const worktreeChanged = newCommit || gitOut(["status", "--porcelain"], TURN_DIR) !== statusBefore;
  const busActive = await busActivitySince(busSeqBefore);
  // #9778: containers this turn created are recorded against its card — and land on the telemetry
  // row, which is the ledger the seat record (#7762) is derived from.
  const dockerNew = newContainers(dockerBefore, listContainers(), `${PERSONA}:${PROJ}`);
  if (dockerNew.length) {
    recordContainers({ path: DOCKERF, card: sessionCard || 0, containers: dockerNew });
    log(`turn started ${dockerNew.length} container(s) — recorded against #${sessionCard || 0}: ${dockerNew.map(c => c.name || c.id).join(", ")}`);
  }
  lastEmptyTurn = !cut && realExit === 0 && effExit === 0 && !opts.state
    && !left && !worktreeChanged && !busActive && !substantiveOutput(spoken);
  if (lastEmptyTurn) log("\x1b[33mexit 0 but the turn was EMPTY — no worktree change, no substantive output, no bus activity\x1b[0m");
  // #6134: what the turn COST, from the CLI's own usage line. Zero means this CLI printed none —
  // never that the turn was free. `trantor seat-why` totals these into today's spend per seat.
  let tokens = parseTurnTokens(ownOut);
  if (opts.state && lastEnvelope) {
    const c = parseEnvelope(lastEnvelope).cost;
    // 0 means "this CLI printed no usage", never "free" — so only overwrite when the envelope
    // actually carried counts.
    if (c) tokens = c.input + c.output + c.cache_read + c.cache_creation;
  }  // Provider session records carry usage missing from stdout; Claude's result envelope carries it.
  // Null leaves the stdout total alone: unknown is never zero. #14663 uses node:sqlite for opencode.
  const usage = cli.pinned && sid ? ocTurnUsage(OC_DB, sid, t0, Date.now())
    : AGENT === "dsh" ? dshTurnUsage(join(homedir(), ".dsh", "sessions"), TURN_DIR, t0, Date.now())
    : DRIVER === "codex" && sid ? codexTurnUsage(join(homedir(), ".codex", "sessions"), sid, TURN_DIR, t0, Date.now())
    : DRIVER === "kimi" ? kimiTurnUsage(join(homedir(), ".kimi-code", "sessions"), sid, t0, Date.now())
    : DRIVER === "agy" ? agyRecord?.usage
    : DRIVER === "claude" ? claudeTurnUsage(lastEnvelope || ownOut)
    : null;
  if (usage) tokens = usageTotal(usage);
  // #11559: every token this turn spent rides the card it served. A card-0 turn (kickoff, pulse,
  // duty) belongs to no card and adds nothing; the counter resets when the served card changes.
  // #13474: a commit is progress and zeroes the count (burn guard).
  if (sessionCard > 0) ({ tokens: cardTokens, commits: cardCommits } = afterTurn({ tokens: cardTokens, commits: cardCommits }, { spent: Number.isFinite(tokens) ? tokens : 0, committed: newCommit }));
  // #9724: usage RESOLVED to all zeros means no model work happened — never success; null stays
  // unknown, never failure, and a shipped commit is real work (stale record, not the turn).
  const zeroUsage = realExit === 0 && effExit === 0 && !newCommit && !left && usageSaysNoWork(usage);
  if (zeroUsage) {
    effExit = 1;
    log("\x1b[31mexit 0 but the session usage record resolved to all zeros — no model work happened; treating as FAILED\x1b[0m");
  }
  // #11230: asking is delivery even without a commit or a completed card move.
  let askVerdict = null;
  if (!cut && realExit === 0 && effExit === 0 && opts.judgeOutcome) {
    askVerdict = await opts.judgeOutcome(t0);
    if (askVerdict) lastEmptyTurn = false;
  }
  // #10197: a turn BOUND to a card contract reads done only on DELIVERY — a NEW commit since the
  // turn started, or the card moved to testing/done under it. The example-project-e shape (exit 0, output, no
  // commit, card still todo) is NO-DELIVERY: the ledger names it and the contract stays owed.
  // Judged on hub reads of the card status; a failed read keeps today's label, never no-delivery.
  let cardStatusAtEnd = "", noDelivery = false, blockedVerdict = "";
  if (!cut && !opts.state && realExit === 0 && effExit === 0 && sessionCard > 0 && cardStatusBefore !== null) {
    let endStatus = null, endTask = null;
    try {
      const { task } = await api(`/card?project=${encodeURIComponent(PROJ)}&id=${sessionCard}`);
      endTask = task;
      endStatus = task ? String(task.status || "") : null;
      const freshNote = (task?.log || []).filter(n => n.by === SESSION && n.ts >= t0
        && !cardLogBefore.some(old => old.ts === n.ts && old.by === n.by && old.text === n.text)).at(-1);
      if (endStatus === "blocked" && (cardStatusBefore !== "blocked" || freshNote)) {
        const note = freshNote || (task?.log || []).at(-1);
        blockedVerdict = `blocked: ${String(note?.text || "").split(/\r?\n/)[0]}`;
        lastEmptyTurn = false;
      }
    } catch { endStatus = null; }
    if (endStatus !== null) {
      cardStatusAtEnd = endStatus;
      const moved = ["testing", "done"].includes(endStatus) && !["testing", "done"].includes(cardStatusBefore);
      // #11551: a card ALREADY at testing/done when the turn began is delivered work — the
      // codex-2 specimen's redelivered contract could neither commit anew nor move the card, and
      // the check parked the seat for work it had already shipped. It only stands while the card
      // still IS testing/done: a mid-turn bounce to doing (endStatus doing) reopens the contract.
      const alreadyDelivered = ["testing", "done"].includes(cardStatusBefore)
        && ["testing", "done"].includes(endStatus);
      noDelivery = !alreadyDelivered && !askVerdict && !blockedVerdict && !newCommit && !moved;
      if (noDelivery) {
        const events = await busMessagesSince(busSeqBefore);
        noDelivery = !turnDelivered({ newCommit, moved, session: SESSION, t0, cardLogBefore, cardLog: endTask?.log || [], events, assigners: opts.assigners, seqBefore: busSeqBefore });
      }
    }
  }
  lastNoDelivery = noDelivery;
  lastNoDeliveryStatus = cardStatusAtEnd;
  if (noDelivery) log(`\x1b[33mexit 0 but the turn DELIVERED NOTHING on #${sessionCard} — no new commit, card still ${cardStatusAtEnd || "unknown"}\x1b[0m`);
  // #5868/#14662: the verdict rides telemetry; an unrecognized failure also keeps its redacted
  // stderr tail on the row and card. A silent cut names its own verdict (#7752): the exit under it
  // is the sweep's SIGPIPE. A box cut passes `cut` so its 137 reads as SIGKILL (#7099); zero usage
  // names its own verdict too (#9724).
  const verdict = runTurn.memoryFailure ? `classified ${runTurn.memoryFailure.reason}: ${runTurn.memoryFailure.evidence}` : stallCut ? stallVerdict() : zeroUsage ? zeroUsageVerdict(ownOut)
    : askVerdict ? askVerdict
    : blockedVerdict ? blockedVerdict
    : noDelivery ? noDeliveryVerdict(sessionCard, cardStatusAtEnd || "unknown")
    : left && effExit === 0 ? silentVerdict(left)
    : verdictFor(realExit, effExit, lastEmptyOutput, ownOut, lastEmptyTurn, cut, newCommit);
  // #6289: every ledger row names in ONE field what happened to the turn — cut, stalled (#7752),
  // api-error, completed — and what it cost (0 means "not reported", never "free"). #7762: `card`
  // binds the row to the card the turn worked (0 = kickoff/pulse) so the seat record attributes
  // empty/stalled turns to the card that produced nothing. `cut` stays too: the drills read it.
  const outcome = runTurn.memoryFailure ? runTurn.memoryFailure.reason : cut ? (stallCut ? "stalled" : "cut") : (effExit !== 0 ? (lastPermissionReject ? "rejected" : "api-error") : noDelivery ? "no-delivery" : lastEmptyTurn ? "empty" : "completed");
  const failure = runTurn.memoryFailure || (effExit !== 0 ? lifted || classifyFailure(effExit, ownOut, lastEmptyOutput, lastEmptyTurn, cut) : null);
  const finalOutcome = askVerdict ? "asked" : blockedVerdict ? "blocked" : !cut && failure?.reason === "refused" ? "rejected" : outcome;
  lastFailureTail = failure?.reason === "crashed" ? failure.stderrTail : "";
  const endedAt = Date.now();
  const transcriptModel = DRIVER === "codex" ? codexTurnModel(join(homedir(), ".codex", "sessions"), t0, TURN_DIR)
    : DRIVER === "kimi" ? kimiTurnModel(join(homedir(), ".kimi-code", "sessions"), sid, t0)
    : DRIVER === "agy" ? agyRecord?.model
    : DRIVER === "claude" ? claudeTurnModel(TRANSCRIPT_DIR, t0) : null;
  // #14654: structured transcript metadata, else the pinned model; free-text model: lines are never read.
  const actualModel = transcriptModel || MODEL || "unknown";
  const telemetryRow = { ts: endedAt, persona: PERSONA, agent: AGENT, project: PROJ, turn: TURN, trigger, card: sessionCard || 0, model: actualModel, duration_ms: endedAt - t0, exit: realExit, effExit, authFailed: failure?.reason === "auth", emptyOutput: lastEmptyOutput, emptyTurn: lastEmptyTurn, verdict, outcome: finalOutcome, tokens };
  if (lastFailureTail) telemetryRow.stderrTail = lastFailureTail;
  if (r.memoryScope) telemetryRow.memoryScope = r.memoryScope;
  if (sessionCard > 0) {
    const failureReason = failure?.reason || classifyFailure(effExit, ownOut, lastEmptyOutput, lastEmptyTurn, cut).reason;
    telemetryRow.attempt = {
      id: `${SESSION}:${t0}:${TURN}`, card: sessionCard, seat: SESSION, project: PROJ,
      provider: providerForModel(DRIVER, actualModel), model: actualModel,
      effort: effortName(turnEffort.effort), harness: DRIVER,
      taskKind: cardKind || "unknown", difficulty: cardDifficulty || "unknown",
      machine: MACHINE_LABEL, start: new Date(t0).toISOString(), end: new Date(endedAt).toISOString(),
      commit: headAfter, outcome: finalOutcome,
      infraFailure: ["out-of-memory", "memory-isolation"].includes(failureReason) || isInfraFailure(finalOutcome, failureReason), tokens: Number.isFinite(tokens) ? tokens : null,
    };
  }
  if (usage) telemetryRow.usage = usage;
  if (telemetryRow.attempt) telemetryRow.attempt.cardRevision = opts.attemptRevision;
  if (dockerNew.length) telemetryRow.containers = dockerNew.map(c => c.name || c.id);
  if (cut) telemetryRow.cut = true;
  if (stallCut) telemetryRow.stalled = true;
  if (extensions) { telemetryRow.extensions = extensions; telemetryRow.boxMs = boxMs; }
  // #7752/#7099: a cut turn's 141/137 is the sweep's own signal (SIGPIPE/SIGKILL), recorded as
  // the cut signal — never read as a quota or crash pattern downstream.
  if (cut) { const sig = cutSignalFor(realExit); if (sig) telemetryRow.cutSignal = sig; }
  telemetry(telemetryRow);
  // #7914: the same facts the ledger row keeps, held in memory for the park notice. Only a BOX cut
  // joins the chain — a turn the stall watchdog ended has its own ladder and park reason (#7752).
  if (cut && !stallCut) cutChain.push({ turn: TURN, trigger, exit: realExit, signal: cutSignalFor(realExit) || "", boxMs, extensions });
  else cutChain = [];
  log(`turn ended (exit ${realExit}${effExit !== realExit ? ` → effective ${effExit} (${failure?.reason})` : ""}, ${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  if (realExit === 0 && effExit === 0) { cmuxStatus("idle", "#8a94a6", "robot"); herdrAgent("idle"); }   // finished this turn, waiting for the next
  // #5965 — TURN END. A clean exit means the seat is idle again; say so right away so the app stops
  // pulsing it even before the next /poll heartbeat. Failure keeps reportFailure's down/errored.
  if (realExit === 0 && effExit === 0) {
    writeTurnState(PERSONA, PROJ, { phase: "idle", since: Date.now() });
    await registerStatus("idle", { phase: "idle", phaseSince: Date.now() });
  }
  // The follow-up rides the SAME session, exactly once. A state step gets none: TIME_BOX_PROMPT
  // would break the byte-identical prefix, and §4.4 says a cut turn never partially applied a patch.
  // A spent plan cannot answer a handoff prompt either; keep its balance for the hold below.
  if (stallCut) runTurn.quotaRows = await balanceRows();
  const quotaStall = stallCut && reasonWithBalances("stalled", runTurn.quotaRows) === "exhausted";
  if (cut && !quotaStall && !inFollowUp && !opts.state) {
    inFollowUp = true;
    try { return await runTurn(composedTurn({ base: TIME_BOX_PROMPT }), false, "time-box follow-up", { orchestrator: opts.orchestrator, assigners: opts.assigners }); }
    finally { inFollowUp = false; }
  }
  // #11855: a clean card turn only; a cut turn belongs to the box follow-up chain, and the handoff
  // follow-up's own end must not arm another.
  if (CAPCFG.cap > 0 && !cut && !inFollowUp && !opts.state && effExit === 0 && sessionCard > 0) {
    const step = capStepProcessed(t0);
    const doneHandoffs = capHandoffs[sessionCard] || 0;
    const act = capDecision({ ...CAPCFG, step, turn: TURN, freshTurn: capFreshTurn, handoffs: doneHandoffs, logged: !!capLogged[sessionCard] });
    if (act === "log-exhausted") {
      capLogged[sessionCard] = true;
      const text = capExhaustedNote(sessionCard, CAPCFG.cap, step, doneHandoffs, CAPCFG.maxHandoffs);
      log(`\x1b[33m${text}\x1b[0m`);
      await api("/task/update", { id: sessionCard, note: text, by: SESSION }).catch(() => {});
    } else if (act === "handoff") {
      log(`\x1b[33mcontext cap: the last step processed ${step} > ${CAPCFG.cap}; #${sessionCard} hands off to a fresh session (${doneHandoffs + 1}/${CAPCFG.maxHandoffs})\x1b[0m`);
      capHandoffs[sessionCard] = doneHandoffs + 1;
      capArmed = { card: sessionCard, tokens: step };
      inFollowUp = true;
      try { await runTurn(composedTurn({ base: capHandoffPrompt(sessionCard) }), false, "context-cap handoff", { orchestrator: opts.orchestrator, assigners: opts.assigners }); }
      finally { inFollowUp = false; }
    }
  }
  return effExit;
}

// What the NEXT state step opens with when the last one was rejected (§4.8: the seat's next step
// begins with the actual failing assertion). Cleared on every accepted patch.
let stateObservation = "";

// ---- Phase 2a: one state step, driven by lib/state/driver.mjs -------------------------------
// The runner is transport and side effects; the driver holds the §4.1 order. Returns an exit code
// so deliverWake's success/failure ladder is untouched.
async function stateTurn({ card, observation, trigger, assigners = [], orchestrator = "" }) {
  const tail = await cardTail(card);
  const r = await runStep({
    seat: SESSION, card, project: PROJ, cwd: TURN_DIR,
    preamble: STATE_PREAMBLE, tail, observation,
    promoted: statePromotedHash,
    now: Date.now(),
    deps: {
      callCli: async (prompt) => {
        // isFirst=true every step ON PURPOSE: a state step carries no `-c`, so there is no session
        // to resume and a stale sid must never be handed to one.
        const exit = await runTurn(composedTurn({ base: prompt }), true, trigger, { state: true, assigners, orchestrator });
        return { exit, stdout: lastEnvelope, cut: lastTurnCut };
      },
      executeAction: async (action) => {
        // `ask` is the one action with an outside effect. State does NOT move cards (§4.7) — the
        // seat calls relay_task_move itself — so `done` and `continue` are recorded and nothing else.
        const ask = String(action?.ask ?? "").trim();
        if (ask) await notifyAssigners(assigners, `❓ ${SESSION} asks on #${card}: ${ask}`);
      },
    },
  });

  statePromotedHash = r.promoted;
  if (r.patchRecord) patchLedger.push(r.patchRecord);

  // §7.3's breaker: a seat whose rolling MALFORMED rate is over budget goes back to the transcript
  // path, and the room is told ONCE. Never repeated — a warning repeated every turn is the thing
  // the monitoring doctrine calls noise, and the condition is a state, not an event.
  if (!breakerTripped) {
    const v = breakerVerdict(patchLedger, SESSION, { window: BREAKER_WINDOW });
    if (v.tripped) {
      breakerTripped = true;
      log(`\x1b[31mstate-mode CIRCUIT BREAKER tripped — ${v.message}; falling back to the transcript path\x1b[0m`);
      await api("/send", {
        from: SESSION, to: "all", project: PROJ, kind: "status",
        text: `⚠️ ${SESSION} left Trantor State: ${v.message} (TDD §7.3 breaker) — back on the transcript path`,
      }).catch(() => {});
    }
  }

  if (!r.ok) {
    // A rejection is NOT a failed turn. The patch was refused, the state is untouched, and the
    // rejection is the next step's observation — which is the loop working, not the seat dying.
    // Only the transport's own exit decides the runner's ladder, and a rejected patch on an exit-0
    // CLI is an exit-0 turn.
    log(`state step rejected (${r.code}): ${String(r.message).slice(0, 200)}`);
    stateObservation = r.observation;
    return r.step && r.step.exit ? r.step.exit : 0;
  }
  stateObservation = "";
  return 0;
}


// ---- main loop ----
const KICKOFF = process.env.CREW_KICKOFF ||
  `You just joined (your arrival was already announced on the bus). 1) relay_inbox — if a contract for you is already waiting, do it now per the Rules. 2) End your turn.\n\n${SEAT_RULES}`;

let LESSONS_RAW = [];
async function loadLessons() {
  try {
    const { lessons } = await api(`/lessons?agent=${encodeURIComponent(AGENT)}&project=${encodeURIComponent(PROJ)}&role=seat`);
    LESSONS_RAW = lessons || [];
  } catch {}
}

// #5683: every prompt section is capped (bin/crew-payload.mjs) and the payload has ONE hard total
// cap; below the caps the composition is byte-identical to the old concatenation.
function composedTurn({ base = "", wakeText = "", wakeCapped, bcastCapped, ctxText = "", againText = "", tailText = "", rulesText = "", lessons = null }) {
  // STABLE FIRST, VOLATILE LAST — a COST decision, not style (#8199): providers cache on an exact
  // prefix from token 0, and the old order opened with the per-turn wake, so no cache could ever
  // hit and ~4,800 identical preamble tokens re-bought at full rate per turn on every seat. The
  // `order` field is the unrelated trim ranking under the total cap (#5683).
  const duration = ms => ms % 60000 === 0 ? `${ms / 60000}m` : `${ms / 1000}s`;
  const time = TURN_MAX_MS > 0
    ? `turn box: ${duration(TURN_MAX_MS)}; ceiling: ${duration(TURN_CEILING_MS)}.`
      + (TURN_EXTENSIONS_MAX > 0
        ? ` While active, the runner can automatically extend +${duration(TURN_EXTEND_MS)} at a deadline, up to ${TURN_EXTENSIONS_MAX} extension(s) (${duration(TURN_MAX_MS + TURN_EXTENSIONS_MAX * TURN_EXTEND_MS)} total).`
        : ` No automatic extensions; the turn ends at ${duration(TURN_MAX_MS)}.`)
    : "turn box: disabled; ceiling: disabled.";
  const tokens = CARD_TOKEN_BUDGET > 0
    ? `per-card token budget: ${CARD_TOKEN_BUDGET.toLocaleString("en-US")} tokens since the last commit; ${cardTokens.toLocaleString("en-US")} counted, ${Math.max(0, CARD_TOKEN_BUDGET - cardTokens).toLocaleString("en-US")} remaining at turn start. A commit resets this counter; the runner checks it after each turn and holds further turns on an over-budget card.`
    : "per-card token budget: disabled.";
  const budget = `${BUDGET_PREFIX}${time} A silent turn can still stop after ${duration(CLOCKS.watchdogMs)}. ${tokens} Use the available budget to complete and verify the card; finish as soon as the work is verified. Do not spend time just to fill the box.\n\n`;
  const built = composePrompt([
    { name: "rules", text: rulesText, trim: "drop", order: 3 },
    { name: "lessons", text: lessons?.text || "", trim: "drop", order: 2 },
    { name: "ctx", text: ctxText, messages: bcastCapped, trim: "drop", order: 1 },
    { name: "budget", text: budget },
    { name: "tail", text: tailText },
    { name: "again", text: againText },
    { name: "base", text: base },
    { name: "wake", text: wakeText, messages: wakeCapped, trim: "truncate", order: 4 },
  ]);
  const parts = built.sections.filter(s => s.chars).map(s => `${s.name} ${s.chars.toLocaleString("en-US")}c`).join(" · ");
  const lessonsNote = lessons && lessons.total ? ` (lessons ${lessons.kept}/${lessons.total})` : "";
  log(`payload: ${parts}${lessonsNote} → ${built.prompt.length.toLocaleString("en-US")}c${built.truncated ? ` \x1b[33mTRUNCATED — ${built.dropped.join("; ")}\x1b[0m` : ""}`);
  return built.prompt;
}

const CARD_REF_RE = /#\d{1,7}(?!\d)/;

// Bus state, not work. The kind says so, which only programs set. What a message says never makes it disappear: a
// sender whose reply owes nothing sets wake:false.
const isReceipt = message => message?.kind === "receipt";
const isStatusBroadcast = message => message?.to === "all" && message.kind === "status";

function isContract(message) {
  const text = String(message?.text || "");
  return message?.kind === "contract" || /^\s*contract\s*:/i.test(text) || CARD_REF_RE.test(text);
}

// A hub staleness alert describes a moment, so it EXPIRES; a peer's message never does, because a
// seat missing a teammate's request is the failure this bus exists to prevent.
const HUB_ALERT_TTL_MS = Number(process.env.TRANTOR_HUB_ALERT_TTL_MS || 30 * 60_000);
const isExpiredHubAlert = (m) =>
  m?.from === "hub:duty" &&
  Number.isFinite(m?.ts) &&
  Date.now() - m.ts > HUB_ALERT_TTL_MS;

function shouldWake(message) {
  if (isExpiredHubAlert(message)) return false;
  if (isReceipt(message) || isStatusBroadcast(message)) return false;
  // #6134: the SENDER decides. `wake:false` says "this is context, not a contract" — it batches
  // into the next turn's prompt like a broadcast and never buys a CLI session of its own.
  if (message?.wake === false) return false;
  if (message?.to === SESSION) {
    // #7766: with wake unset or true the sender's flag IS the decision. No keyword, card or
    // sender-shape heuristic on the body second-guesses a direct message any more, so a plain
    // question buys its turn. kind:status stays chatter; what is still demoted tells the sender
    // (see the demotion notice at the wake split).
    if (message?.kind === "status") return false;
    return true;
  }
  return message?.to === "all"
    && isContract(message)
    && (message.text.includes(`@${PERSONA}`) || message.text.toLowerCase().includes(`${PERSONA.toLowerCase()}:`));
}

// #6228: the operator's declared project links, cached briefly so a burst of wakes doesn't hit
// /policy per message. Fails CLOSED on an unreachable hub (keeps whatever was last known, empty
// on a cold start) — the mechanical fence the hub enforces at write time must not go soft just
// because the read-side cache call happened to miss.
let linksCache = { at: 0, links: [], readFailed: false };
async function currentLinks() {
  if (Date.now() - linksCache.at < 60000) return linksCache.links;
  try {
    const r = await api("/policy");
    if (!Array.isArray(r?.links)) throw new Error(r?.error || "policy response has no links");
    linksCache = { at: Date.now(), links: r.links, readFailed: false };
  } catch (error) {
    if (!linksCache.readFailed) log(`project links read failed: ${error.message}`);
    linksCache = { ...linksCache, at: Date.now(), readFailed: true };
  }
  return linksCache.links;
}

function askedExcerpt(message) {
  let text = String(message?.text || "").replace(/\s+/g, " ").trim();
  const nested = text.search(/\s+[·|]\s*asked\s*:/i);
  if (nested >= 0) text = text.slice(0, nested).trim();
  return text.slice(0, 120);
}

// #7763/#7765: the card a wake binds to, with message-cards out of the race — a transcript of a
// bus message parked on the board is never work, and chasing one (or a phantom id) is how a turn
// burns on bookkeeping. Only a CONFIRMED message-card title reroutes, to the seat's OWN newest
// open card (same statuses/ordering as relay_board's mine view); a phantom binds nothing.

// #13923: the reroute lands only on a card THIS instance may work (newer than its start, or
// contracted to it after) — never an assignment the reused name inherited from a predecessor.
async function newestOwnCard(session, why, messages = []) {
  try {
    const { tasks } = await api(`/tasks?project=${encodeURIComponent(PROJ)}`);
    const own = (Array.isArray(tasks) ? tasks : [])
      .filter((t) => t.assignee === session && OPEN_CARD_STATUSES.includes(t.status) && !isMessageCardTitle(t.title));
    let eligible = own;
    if (own.some((t) => (Number(t.ts) || 0) < BOOT_TS)) {
      // Contracts in hand (this wake batch) plus everything the hub still shows as delivered to
      // this session — a contract consumed turns ago still counts, so long as it is post-boot.
      const contracted = contractedCardIds(messages, { session, bootTs: BOOT_TS });
      try {
        const r = await api(`/inbox?session=${encodeURIComponent(session)}&since=0&peek=1`);
        for (const id of contractedCardIds(r?.messages, { session, bootTs: BOOT_TS })) contracted.add(id);
      } catch { /* inbox unreadable: the in-hand batch still decides; the fence holds */ }
      eligible = own.filter((t) => ownCardForInstance(t, { bootTs: BOOT_TS, contractedIds: contracted }));
    }
    const list = eligible.sort((a, b) => (b.updated || b.ts || 0) - (a.updated || a.ts || 0));
    if (list.length) log(`${why} — resolved to the seat's own #${list[0].id} (${list[0].status})`);
    else log(`${why} — and the seat has no open card, so this turn carries no card binding`);
    return list.length ? list[0].id : 0;
  } catch { return 0; }   // board unreadable: no binding beats a guessed one
}
async function resolveWakeCard(messages, { session, cards }) {
  // #10824: the contract message BEING SERVED names the card — the newest direct message's own
  // binding — never a contract still queued behind it and never the session's previous card.
  const cited = servedContractCard(messages, { session });
  if (!(cited > 0)) return 0;
  try {
    const { task } = await api(`/card?project=${encodeURIComponent(PROJ)}&id=${cited}`)
      .catch(error => { if (error.status === 404) return {}; throw error; });
    if (task) cards?.set(cited, task);
    if (!task) { log(`#${cited}: the wake cites a card this board does not have — no card binding; the mine view is the first call`); return 0; }
    if (isMessageCardTitle(task.title)) return newestOwnCard(session, `#${cited} is a message-card ("${String(task.title).slice(0, 60)}")`, messages);
    return cited;
  } catch { return cited; }   // hub unreachable: keep the pre-#7763 reading rather than drop a contract
}

/// A runner that is gone must not stay "online, idle" until the hub notices the silence. A replacement has another id.
async function leaveHub() {
  await api("/unregister", { session: SESSION, project: PROJ, runnerId: process.env.CREW_RUNNER_ID || "" })
    .catch(error => log(`could not sign off from the hub: ${error.message}`));
}
/// An error of the runner itself ends it. Exit 1 makes the pane's shell clean up behind it (bin/crew/runner-exit.mjs).
async function endedBy(error) {
  console.log(`\x1b[31m[runner] ENDED: ${redactKeys(String(error?.stack || error))}\x1b[0m`);
  const { wake, card } = seatState.state;
  const kept = wake.length ? ` ${wake.length} message(s) are kept for its next start.` : "";
  const text = redactKeys(`🛑 ${SESSION} ended by an error in its runner: ${String(error?.message || error).slice(0, 300)}.${kept} Start it again with: ${REVIVE_COMMAND}`);
  telemetry({ ts: Date.now(), persona: PERSONA, project: PROJ, text });
  const say = async () => {
    await outbox.post({ from: SESSION, to: "all", text, project: PROJ, kind: "status" });
    const orch = await orchestratorTarget(wake);
    if (orch && orch !== SESSION) await outbox.post({ from: SESSION, to: orch, text, project: PROJ, kind: "alert" });
    if (card > 0) await api("/task/update", { id: card, note: text, by: SESSION }).catch(() => {});
    await leaveHub();
  };
  await Promise.race([say(), new Promise(done => setTimeout(done, 20_000))])
    .catch(failure => log(`could not report the end: ${failure.message}`));
  process.exit(1);
}

(async () => {
  await loadLessons();
  const restored = seatState.state;
  // The record owns the position, also when nothing is queued: only a seat without one starts at the hub's newest message.
  const known = releaseState?.cursor
    ?? (process.env.CREW_SWAP_STAGE ? JSON.parse(readFileSync(`${process.env.CREW_SWAP_STAGE}.release`, "utf8")).cursor : restored.cursor);
  let positioned = Number.isFinite(known), cursor = positioned ? known : 0;
  // What this seat finished without this record. A restart in place and a swap come straight from the runner before.
  const finished = new Set();
  let handedBefore = 0, catchUpTries = 0;
  let caughtUp = !positioned || !!releaseState || !!process.env.CREW_SWAP_STAGE;
  // What the catch-up found lives here only until a poll has moved the position past it.
  let polled = caughtUp, emptied = restored.emptied, startId = restored.startId;
  async function catchUp() {
    if (!positioned) { cursor = await firstPosition({ api, session: SESSION, lost: !!seatState.damaged }); positioned = true; }
    if (!caughtUp) {
      let found;
      try { found = await finishedSince({ api, session: SESSION, cursor, queue: restored.wake, emptied, startId: restored.startId }); }
      catch (error) {
        // Without a hub the seat waits, and so it does for one that is busy. One that is up and still fails here must not
        // leave it deaf: rather a repeat.
        const busy = [429, 502, 503, 504].includes(error.status);
        if (!busy && await api("/health").then(health => health?.ok === true, () => false)) catchUpTries++;
        if (catchUpTries < 3) throw error;
        caughtUp = true;
        return log(`the hub does not say what this seat finished elsewhere, going on without it: ${error.message}`);
      }
      handedBefore = found.upTo;
      for (const id of found.ids) finished.add(id);
    }
    caughtUp = true;
    if (finished.size) log(`already finished by this seat, not taken again: ${[...finished].map(id => `#${id}`).join(", ")}`);
  }
  await catchUp().catch(error => log(`no position on the bus yet: ${error.message}`));
  if (positioned) pendingCursor = cursor;
  // #15362: a restart is where finished contracts used to come back — prune before announcing.
  const restoredPrune = await pruneOwed(restored.wake.filter(m => shouldWake(m) && !finished.has(m.id)), "on runner restart");
  const owedWake = restoredPrune.kept;
  // kind "agent" on every beat (#6075): the peer row's kind is the hub's OWN record of what a
  // session is — the overseer's declared-crew exemption reads it, and on the remote hub there is
  // no crew-windows.txt to fall back to. /register preserves absent fields, so a seat running an
  // older runner never loses a kind an updated one stamped.
  await api("/register", { session: SESSION, project: PROJ, status: "crew member booting", persona: PERSONA, agent: AGENT, llm: AGENT, model: MODEL, kind: "agent", adapterVersion: CREW_ADAPTER_VERSION }).catch(() => {});
  const savedAnswer = restored.ask && await askAnswer(restored.ask, owedWake);
  awaitingAsk = savedAnswer || (!owedWake.length && restoredPrune.dropped.length) ? null : restored.ask;
  // Legacy entries are valid only for mail predating this seat start. New mail needs evidence;
  // an upgrade must not resurrect a historical backlog whose cursor was already consumed.
  seenLedger = restored.seen;
  let pendingWake = owedWake;
  let pendingBcast = restored.bcast.filter(m => !isExpiredHubAlert(m) && !isReceipt(m) && !isStatusBroadcast(m));
  const quotaReleasedAtBoot = await refreshQuotaPark(owedWake.length > 0 && !awaitingAsk);
  if (!parkState?.trial) await answerParkedContracts(owedWake, owedWake);
  // Before the first line about this seat: what it says and what `trantor duty status` reads must agree.
  // #7914: a park belongs to the runner that made it, so a cold start drops the one before it.
  saveSeat({ park: parkState, resume: null });
  savePending(pendingWake, pendingBcast);
  // Announce runner-side, signed as THIS seat: the runner process is per-seat by construction, so
  // its signature cannot be borrowed the way a shared opencode MCP daemon once borrowed identities.
  try {
    const { sfetchJson } = await import("../lib/signed-fetch.mjs");
    const { loadOrCreate } = await import("../lib/identity.mjs");
    const said = await sfetchJson(`${HUB}/send`, {
      identity: loadOrCreate(SESSION, "agent"),
      payload: { from: SESSION, to: "all", project: PROJ, kind: "status", text: startLine(AGENT, seatState.state, { model: MODEL, revive: REVIVE_COMMAND, damaged: seatState.damaged }) },
      signal: AbortSignal.timeout(2500),
    });
    if (said.ok) startId = Number((await said.json()).id) || startId;
  } catch {}
  if (ROLE === "orchestrator") {
    const fleetScan = spawn(process.execPath, [join(import.meta.dirname, "unmerged.mjs"), "--project", PROJ, "--json"], {
      cwd: DIR, detached: true, stdio: "ignore", timeout: 30_000,
      env: { ...process.env, RELAY_SESSION: SESSION, RELAY_PROJECT: PROJ, RELAY_URL: HUB },
    });
    fleetScan.unref();
  }
  if (releaseState || RUNNER_ARGV.includes("--await-contract")) {
    const since = Date.now();
    const phase = parkState ? "parked" : "idle";
    writeTurnState(PERSONA, PROJ, { phase, since, runnerDir: DIR });
    await registerStatus(parkState ? `parked (${parkState.reason}) · ${parkState.continuation?.summary || ""}` : "idle", { phase, phaseSince: since });
  }

  if (seenLedger.length) log(`\x1b[33m${seenLedger.length} consumed message id(s) restored from the seat record — the poll keeps standing down on them\x1b[0m`);
  if (awaitingAsk) {
    log(`resuming a held ask (#${awaitingAsk.id}) — the queue stays owed until ${awaitingAsk.to || "the assigner"} answers`);
  }
  // Say what the restore SHED, not just what it kept. A queue that quietly halves itself on restart
  // is indistinguishable from one that lost real work, and this is the moment the expiry above
  // actually bites — a wedged seat comes back carrying only what still means something.
  const shed = restored.wake.filter(isExpiredHubAlert).length +
               restored.bcast.filter(isExpiredHubAlert).length;
  // #14920: a swap's saved work may have been reassigned after transfer. Read newer messages first.
  let refreshSwapInbox = !!process.env.CREW_SWAP_STAGE && pendingWake.length > 0;
  stampWakeDelivery(pendingWake);
  if (shed) {
    log(`\x1b[33mdropped ${shed} expired hub staleness alert(s) older than ${Math.round(HUB_ALERT_TTL_MS / 60000)}m — they describe conditions that have long since changed\x1b[0m`);
  }
  let retryAt = quotaReleasedAtBoot || parkState?.trial ? 0 : parkState?.until || restartRetryAt(releaseState?.retryAt);            // 0 = deliver at the next opportunity
  let deliveryFails = releaseState?.deliveryFails || 0;      // consecutive failed attempts at the SAME pending batch
  let noDeliveryRetry = releaseState?.noDeliveryRetry || false;
  let brakes = 0;      // "too many requests" in a row on a plan with quota left (#19040)
  askAnswerId = releaseState?.askAnswerId || savedAnswer?.id || 0;
  askReleased = releaseState?.askReleased || Boolean(savedAnswer && sessionCard && !owesReadContract(savedAnswer, SESSION));
  if (pendingWake.length) log(`\x1b[33m${pendingWake.length} message(s) survived from a previous run — redelivering\x1b[0m`);

  const worktreeStatus = createWorktreeStatusReporter({
    cwd: TURN_DIR, seat: PERSONA, project: PROJ, machine: MACHINE_LABEL,
    post: async status => {
      const result = await api("/worktree-status", status);
      if (!result?.ok) throw new Error(result?.error || "hub rejected snapshot");
    },
    log,
  });
  worktreeStatus.start();
  // Managed machine copies deliberately have no remotes; the inviting machine pushes to them.
  const unmerged = gitOut(["remote"], TURN_DIR).split("\n").includes("origin") ? createUnmergedReporter({
    cwd: TURN_DIR, branch: `seat/${PERSONA}`, session: SESSION, seat: PERSONA, project: PROJ,
    post: async report => {
      const result = await api("/unmerged", report);
      if (!result?.ok) throw new Error(result?.error || "hub rejected unmerged report");
    }, log,
  }) : null;
  if (unmerged) unmerged.start();
  else log("unmerged reporting skipped: this checkout has no origin remote");
  // #7778: the session's own inbox read got there first, so the poll stands down on these.
  const alreadyRead = m => {
    if (finished.has(m.id)) return true;
    const entry = seenLedger.find(e => e.id === m.id);
    // Moved after the message was sent. A bare id is from a release that took the seat's word for it.
    const moved = (entry?.completedCards || []).filter(row => Array.isArray(row) && row[1] >= m.ts).map(row => row[0]);
    return entry && (entry.handled === true || Number(m.ts) <= BOOT_TS) && !owesReadContract(m, SESSION, moved);
  };
  outbox.start();   // between turns; during one the watchdog does it (bin/turn-watchdog.mjs)
  // #17851: a finished card's check, run between turns; a failure comes back through this queue.
  const seatChecks = createSeatChecks({
    session: SESSION, project: PROJ, seat: PERSONA, dir: TURN_DIR, source: DIR, ownBranch: IN_SEAT_WORKTREE,
    busDir: process.env.AGENT_BUS_DIR || join(homedir(), ".agent-bus"), limitMs: Number(process.env.TRANTOR_CHECK_LIMIT_MS) || undefined,
    api: (path, body) => api(path, body, true), log, notify: notifyAssigners, status: registerStatus, orchestrator: () => orchestratorTarget(), wakes: shouldWake,
    inbox: async () => ((await api(`/inbox?session=${encodeURIComponent(SESSION)}&since=${cursor}&peek=1`)).messages || [])
      .filter(m => m.from !== SESSION && !alreadyRead(m)),
    queue: { get: () => pendingWake, set: next => { pendingWake = next; savePending(pendingWake, pendingBcast); } },
  });
  await seatChecks.tick();

  // #7060: the turn the boot line was read as a promise about. It is a transcript turn by
  // construction and now says so, in the same breath as the line that armed the mode.
  if (!releaseState && !RUNNER_ARGV.includes("--await-contract") && !refreshSwapInbox && !pendingWake.length) {
    stateSkip("kickoff");
    const ec0 = await runTurn(composedTurn({ base: KICKOFF, lessons: turnContract(LESSONS_RAW, "").lessons }), !runnerOption("resume"), runnerOption("resume") ? "reboot resume" : "kickoff", { orchestrator: await orchestratorTarget() });
    await unmerged?.turnEnded().catch(error => log(`unmerged report failed: ${error.message}`));
    if (ec0) {
      await reportUnaskedFailure(ec0, "kickoff", pendingWake.length, pendingWake);
      if (runTurn.memoryFailure) retryAt = await parkSeat(runTurn.memoryFailure.reason, pendingWake.length, 0, { evidence: runTurn.memoryFailure.evidence });
    }   // a failed kickoff = the "fired up, died, nobody knew" case
    // #7778: the kickoff is a turn like any other — a message that landed mid-kickoff and was read
    // through the session's own inbox is consumed by a successful kickoff, and the first poll must
    // not wake on it. Same reconcile, same clean-boundary rule as deliverWake below.
    else if (positioned && caughtUp) await reconcileSessionReads(cursor);
  } else if (releaseState) {
    const text = `runner restarted onto ${bootVersion}`;
    log(text);
    telemetry({ ts: Date.now(), text, version: bootVersion });
    await api("/send", { from: SESSION, to: "all", project: PROJ, kind: "status", text }).catch(() => {});
  }
  let lastTurnAt = releaseState?.lastTurnAt || Date.now();
  async function checkRetirement() {
    const bus = process.env.AGENT_BUS_DIR || process.env.RELAY_DATA_DIR || join(homedir(), ".agent-bus");
    const policy = seatRetirementPolicy(machineConfig, PROJ);
    const state = { persona: PERSONA, now: Date.now(), lastTurnAt, park: parkState,
      owed: pendingWake.length || awaitingAsk || budgetStop || PULSE_MS, turning: readTurnState(PERSONA, PROJ)?.phase === "working", policy };
    if (!seatRetirementReason({ ...state, cards: [] })) return;
    try {
      const result = await api(`/tasks?project=${encodeURIComponent(PROJ)}&fields=slim`);
      const cards = Array.isArray(result.tasks) ? result.tasks.filter(card => card.assignee === SESSION) : null;
      if (cards && sessionCard > 0 && !cards.some(card => card.id === sessionCard)) {
        const bound = await api(`/card?project=${encodeURIComponent(PROJ)}&id=${sessionCard}`);
        if (!bound.task) return;
        if (bound.task.assignee === SESSION) cards.push(bound.task);
      }
      const reason = seatRetirementReason({ ...state, cards });
      if (!reason) return;
      const quiet = async () => {
        const inbox = await api(`/inbox?session=${encodeURIComponent(SESSION)}&since=${cursor}&peek=1&retirement=1`);
        if (!seatRetirementReason({ ...state, cards, turning: readTurnState(PERSONA, PROJ)?.phase === "working",
          openContract: inbox.openContract !== false })) return false;
        return !inbox.superseded && !inbox.rewound && Array.isArray(inbox.messages) && !inbox.messages.some(shouldWake) && !pendingWake.length && !awaitingAsk && !budgetStop;
      };
      if (!await quiet()) return;
      savePending(pendingWake, pendingBcast);
      const retired = await retireIdleSeat({ bus, project: PROJ, persona: PERSONA, session: SESSION,
        reason, sid, now: Date.now(), attemptId: BOOT_TS, post: api, cards, quiet, log,
        worktree: IN_SEAT_WORKTREE ? TURN_DIR : "",
        sharedWorktree: IN_SEAT_WORKTREE ? "" : gitOut(["rev-parse", "--show-toplevel"], TURN_DIR),
        stopContainers: () => janitorStop("seat retired") });
      writeTurnState(PERSONA, PROJ, { phase: "retired", since: Date.now(), reason });
      closeRetiredPane(retired.rows);
      process.exit(0);
    } catch (error) { log(`retirement held: ${error.message}`); }
  }
  let lastRowSweep = 0;
  function sweepDeadRows() {
    if (Date.now() - lastRowSweep < 300000) return;
    lastRowSweep = Date.now();
    const snapshot = spawnSync("ps", ["-axww", "-o", "command="], { encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 ** 2 });
    if (snapshot.status !== 0 || !snapshot.stdout.trim()) return;
    try {
      const bus = process.env.AGENT_BUS_DIR || process.env.RELAY_DATA_DIR || join(homedir(), ".agent-bus");
      pruneDeadSeatRows({ path: join(bus, "crew-windows.txt"), project: PROJ, commands: snapshot.stdout.split("\n") });
    } catch (error) { log(`stale seat rows retained: ${error.message}`); }
  }
  async function checkTurnless() {
    const cardStatuses = {};
    for (;;) {
      const candidate = turnlessContract({
        messages: cardHolds.free(pendingWake), session: SESSION, nowMs: Date.now(), lastTurnStartedAt,
        awaitingAsk: !!awaitingAsk, parked: !!parkState,
        pausedCards: budgetStop ? [budgetStop.card] : [], cardStatuses, stuckAfterMs: TURNLESS_MS,
      });
      if (!candidate) return;
      const key = `${candidate.wakeId}:${candidate.deliveredAt}`;
      if (turnlessAlertKey === key) return;
      if (candidate.card && cardStatuses[candidate.card] === undefined) {
        const status = await api(`/card?project=${encodeURIComponent(PROJ)}&id=${candidate.card}`)
          .then(r => String(r?.task?.status || "")).catch(() => "");
        cardStatuses[candidate.card] = status;
        if (NON_RUNNABLE_CARD_STATUSES.has(status)) continue;
      }
      turnlessAlertKey = key;
      const age = candidate.ageMs >= 60e3 ? `${Math.floor(candidate.ageMs / 60e3)}m` : `${Math.floor(candidate.ageMs / 1000)}s`;
      const card = candidate.card ? ` card #${candidate.card}` : "";
      const last = candidate.lastTurnStartedAt ? new Date(candidate.lastTurnStartedAt).toISOString() : "never";
      const text = `⚠️ ${SESSION} alive-but-turnless — wake #${candidate.wakeId}${card} delivered ${age} ago, no turn started; runner pid ${process.pid}, phase idle, last turn start ${last}. Check wake delivery and the runner process.`;
      const evidence = { wakeId: candidate.wakeId, card: candidate.card, deliveredAt: candidate.deliveredAt, ageMs: candidate.ageMs, pid: process.pid, lastTurnStartedAt: candidate.lastTurnStartedAt };
      writeTurnState(PERSONA, PROJ, { phase: "idle", fault: "alive-but-turnless", turnless: evidence, alertDelivery: "sending" });
      await registerStatus(`FAULT alive-but-turnless · wake #${candidate.wakeId}${card}`, { phase: "idle", fault: "alive-but-turnless" });
      const to = await orchestratorTarget([candidate.message]);
      let delivered = false;
      if (to) {
        try {
          const response = await api("/send", { from: SESSION, to, text, project: PROJ, kind: "alert" });
          delivered = !!response && response.ok !== false;
        } catch {}
      }
      writeTurnState(PERSONA, PROJ, { alertDelivery: delivered ? "delivered" : "failed" });
      if (!delivered && candidate.card) {
        await api("/task/update", { id: candidate.card, by: SESSION,
          note: `alive-but-turnless: wake #${candidate.wakeId} has had no turn start for ${age}; runner pid ${process.pid}. Alert delivery FAILED; this note and the local turn-state file retain the incident.` }).catch(() => {});
      }
      cmuxStatus("turnless", "#ef6a6a", "alert", { alert: true, priority: 90 });
      log(`${text} · alert delivery ${delivered ? "succeeded" : "FAILED"}`);
      return;
    }
  }
  let heldRelease = "";
  function restartForRelease() {
    if (!polled) return;
    const version = installedVersion();
    if (!newerVersion(version, bootVersion) || attemptedVersions.has(version)) return;
    attemptedVersions.add(version);
    // SAFETY: older supported Node releases lack in-place exec; never replace it with a duplicate runner.
    // oxlint-disable-next-line anti-slop/no-runtime-typeof
    if (typeof process.execve !== "function") {
      log(`runner upgrade to ${version} requires Node with process.execve; restart manually`);
      return;
    }
    try {
      // Persist before exec: a held contract and a released ask both survive the boundary.
      saveForRelease(seatState, { cursor: positioned ? cursor : null, wake: pendingWake, bcast: pendingBcast, seen: seenLedger, ask: awaitingAsk,
        park: parkState, card: sessionCard, sid, attempts: { fails: deliveryFails, retryAt, noDelivery: noDeliveryRetry },
        turn: TURN, askReleased, askAnswerId, lastTurnAt, lastTurnStartedAt, turnlessAlertKey, attempted: [...attemptedVersions], bootTs: BOOT_TS,
        cardTokens, cardCommits, cardStartedAt, budgetStop, budgetRetryAt, capHandoffs, capLogged, capArmed, capFreshTurn });
    } catch (error) {
      // A full disk is not the version's fault: the next round between polls tries again, and says so once.
      attemptedVersions.delete(version);
      if (heldRelease !== version) log(`restart onto ${version} waits until this seat's record can be saved: ${error.message}`);
      heldRelease = version;
      return;
    }
    try {
      process.execve(process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1)],
        { ...process.env, CREW_RELEASE_STATE: RESUME_MARK });
    } catch (error) { log(`runner restart failed: ${error.message}`); }
  }
  if (PULSE_MS) log(`pulse armed — mission re-read every ${Math.round(PULSE_MS / 1000)}s (${MISSION_FILE})`);
  log(`parked — long-polling the bus as ${SESSION} (free; this poll is also the heartbeat)`);

  // #14850: running seats report health by default; an explicit false opts out.
  if (machineConfig.healthHeartbeat !== false) {
    // A throw while building the payload must never reach the process: an unhandled rejection
    // here took a seat runner down on 0.18.131.
    const beat = () => {
      try { return api("/machines/health", { ...healthPayload(defaultOs, MACHINE_LABEL, Date.now, hostId(), process.platform), project: PROJ }).catch(() => {}); }
      catch { return Promise.resolve(); }
    };
    beat();
    setInterval(beat, HEALTH_BEAT_MS).unref?.();
    log(`machine health heartbeat armed as ${MACHINE_LABEL} every ${Math.round(HEALTH_BEAT_MS / 1000)}s`);
  }

  let hubUnreachableSince = 0;
  // #19011: the last net. Trouble with the hub costs time, never the runner; what is queued stays queued.
  let hubTroubles = 0;
  for (;;) {
    try { await serve(); }
    catch (error) {
      if (!error?.fromHub) throw error;
      const wait = RETRY_MS[Math.min(hubTroubles++, RETRY_MS.length - 1)];
      retryAt = Math.max(retryAt, Date.now() + wait);
      savePending(pendingWake, pendingBcast);
      log(`\x1b[31m${error.message}: ${pendingWake.length} message(s) stay queued, next attempt in ${Math.round(wait / 1000)}s\x1b[0m`);
      await new Promise(done => setTimeout(done, Math.min(wait, 5000)));
    }
  }
  async function serve() { while (true) {
    // Everything the last poll handed over is queued or answered by now, so its position may be kept.
    if (positioned) pendingCursor = cursor;
    savePending(pendingWake, pendingBcast);
    if (cardHolds.keep(pendingWake)) await registerStatus("idle", { phase: "idle", phaseSince: Date.now() });
    const foreign = await cardHolds.check(pendingWake);
    // Said again at each look: a restart or another card's turn has set the seat back to idle meanwhile.
    if (foreign.length && !parkState) await registerStatus(foreignStatus(foreign[0]), { phase: "held" });
    saveSeat({ card: sessionCard, sid: sid || "", attempts: { fails: deliveryFails, retryAt, noDelivery: noDeliveryRetry }, emptied, startId: emptied ? restored.startId : startId });
    if (output.gone) {
      const text = goneText({ session: SESSION, owed: pendingWake.length, revive: REVIVE_COMMAND });
      telemetry({ ts: Date.now(), persona: PERSONA, project: PROJ, text });
      await api("/send", { from: SESSION, to: "all", text, project: PROJ, kind: "status" }).catch(() => {});
      await leaveHub();
      process.exit(0);
    }
    restartForRelease();
    sweepDeadRows();
    await seatChecks.tick();
    if (await refreshQuotaPark(pendingWake.length > 0 && !awaitingAsk)) {
      retryAt = 0; deliveryFails = 0; lastTurnAt = Date.now();
      const idle = { phase: "idle", phaseSince: Date.now() };
      if (!pendingWake.length) idle.card = 0;
      await registerStatus("idle", idle);
    } else if (parkState?.reason === "exhausted" && !parkState.trial) retryAt = parkState.until;
    if (unansweredContracts.length && !parkState?.trial) await answerParkedContracts([], pendingWake);
    // pulse first: a due mission beat runs even on a silent bus. Measured from the END of the
    // last turn, so a long turn doesn't stack an immediate pulse on top of itself.
    if (!refreshSwapInbox && caughtUp && !parkState && !(brakes && Date.now() < retryAt) && PULSE_MS && Date.now() - lastTurnAt >= PULSE_MS) {
      stateSkip("pulse");
      const ecp = await runTurn(composedTurn({ base: PULSE_PROMPT + "\n\n", ...turnContract(LESSONS_RAW, PULSE_PROMPT) }), false, "pulse", { orchestrator: await orchestratorTarget() });
      await unmerged?.turnEnded().catch(error => log(`unmerged report failed: ${error.message}`));
      // #7778: a pulse turn is also a clean boundary when it succeeds — same reconcile rule.
      if (ecp) {
        await reportUnaskedFailure(ecp, "pulse");
        if (runTurn.memoryFailure) retryAt = await parkSeat(runTurn.memoryFailure.reason, pendingWake.length, 0, { evidence: runTurn.memoryFailure.evidence });
      }
      else { await reconcileSessionReads(cursor); await reportHealthy(); }
      lastTurnAt = Date.now();
      log("parked — waiting for the next message or pulse");
      continue;
    }
    // A due REDELIVERY runs before we go back to waiting: during an outage the bus is silent, so
    // the retryAt timer is the only thing that will ever move these messages. #7756: a held ask
    // is owed but NEVER redelivered. #11559: a budget-paused card paces its own redeliveries on
    // budgetRetryAt - a clock that never delays a poll-delivered contract for a different card.
    if (budgetStop && budgetRetryAt > Date.now() && budgetProbeAt && Date.now() >= budgetProbeAt && pendingWake.length && !awaitingAsk) {
      budgetProbeAt = Date.now() + BUDGET_PROBE_MS;
      const probe = await pausedCardState(budgetStop.card);
      if (["testing", "done", "failed"].includes(probe.status) || cardMovedSince({ paused: budgetStop, ...probe, session: SESSION })) budgetRetryAt = 0;
    }
    if (!refreshSwapInbox && caughtUp && cardHolds.free(pendingWake).length && !awaitingAsk && Date.now() >= retryAt && Date.now() >= budgetRetryAt) { await deliverWake(); hubTroubles = 0; continue; }
    await checkTurnless();
    // cap the long-poll hold so neither a due pulse nor a due redelivery waits out a silent 280s window
    const due = [];
    if (parkState?.reason === "exhausted") due.push(quotaCheckDue(parkState) - Date.now());
    if (seatChecks.owes()) due.push(seatChecks.dueIn());
    if (PULSE_MS) due.push(PULSE_MS - (Date.now() - lastTurnAt));
    if (cardHolds.waiting.length) due.push(cardHolds.dueAt() - Date.now());
    if (cardHolds.free(pendingWake).length && !awaitingAsk) due.push(Math.min(retryAt, budgetRetryAt || retryAt) - Date.now());
    if (budgetStop && budgetProbeAt && pendingWake.length && !awaitingAsk) due.push(budgetProbeAt - Date.now());
    const holdS = refreshSwapInbox ? 0 : due.length
      ? Math.max(5, Math.min(280, Math.ceil(Math.min(...due) / 1000)))
      : 280;
    let msgs = [];
    try {
      if (!(positioned && caughtUp)) {
        await catchUp();
        pendingWake = pendingWake.filter(m => !finished.has(m.id));
        hubUnreachableSince = 0;
        continue;   // what is owed goes first
      }
      const r = await api(`/poll?session=${encodeURIComponent(SESSION)}&since=${cursor}&wait=${holdS}`);
      if (refreshSwapInbox && !Array.isArray(r.messages)) throw new Error("swap inbox refresh returned no messages array");
      msgs = r.messages || [];
      if (r.cursor !== undefined && r.cursor !== null && Number.isFinite(Number(r.cursor))) {
        const reportedCursor = Number(r.cursor);
        if (reportedCursor < cursor) log(`cursor rewound by hub ${cursor} -> ${reportedCursor}`);
        cursor = reportedCursor;
        positioned = true;
      }
      refreshSwapInbox = false;
      polled = true; emptied = false;
    } catch (e) {
      // Deadline-abort on the LONG-POLL is not an outage — it means the hold expired with no hub
      // response (stalled event loop, napped machine, dead socket). Reconnect immediately and say
      // so calmly; reserve the scary "hub unreachable" + 5s backoff for real connection failures.
      const expired = e && (e.name === "TimeoutError" || /abort/i.test(String(e.message)));
      if (TEST_SANDBOX) {
        hubUnreachableSince ||= Date.now();
        if (Date.now() - hubUnreachableSince >= TEST_HUB_DEAD_AFTER_MS) {
          log(`test hub unreachable for ${Math.round((Date.now() - hubUnreachableSince) / 1000)}s — exiting`);
          process.exit(0);
        }
      }
      log(expired ? `long-poll hold expired with no hub response — reconnecting`
        : `${e instanceof HubRefusal && e.status < 500 ? e.message : `hub unreachable (${e.message})`} — retrying in 5s`);
      await new Promise(s => setTimeout(s, expired ? 250 : 5000)); continue;
    }
    hubUnreachableSince = 0;
    await worktreeStatus.heartbeat();
    if (!msgs.length) { await checkRetirement(); continue; } // retirement requires a quiet inbox
    // never wake on your own broadcasts: a claude seat's report contains "claude:" and matched the
    // @mention filter, buying one echo turn per report (seen live on the first pulsed orchestrator)
    msgs = msgs.filter(m => m.from !== SESSION);
    // A receipt is the terminal state of a contract, never a new contract. Consume typed receipts,
    // reply-linked outcomes, and the old stable marker before direct-address logic sees them. Status
    // broadcasts are presence chatter and are dropped rather than saved as future prompt context.
    msgs = msgs.filter(m => !isReceipt(m) && !isStatusBroadcast(m));
    const all = msgs;
    msgs = await dropCancelled(all);
    if (msgs !== all && !msgs.length) continue;
    // #7778: ids in the seen-set already reached the model through the session's own inbox read
    // mid-turn (recorded at the last clean turn boundary). The poll filters by THIS runner's cursor,
    // not the shared ledger, so the second reader stands down here and the cursor adopts the consumed
    // ids. Filtering BEFORE the wake/bcast split keeps a dupe out of #7766's demoted-sender notice.
    if (seenLedger.length || finished.size) {
      const seenIds = new Set(msgs.filter(alreadyRead).map(m => m.id));
      const dupes = msgs.filter(m => seenIds.has(m.id));
      if (dupes.length) {
        log(`duplicate delivery suppressed — ${dupes.map(m => `#${m.id}`).join(", ")} already consumed by this seat`);
        msgs = msgs.filter(m => !seenIds.has(m.id));
        const top = Math.max(...dupes.map(m => m.id));
        if (top > cursor) cursor = top;
        seenLedger = seenLedger.filter(e => e.id > cursor);
      }
    }
    // #5760: the hub's hourly same-project-sessions FYI is coordination context, batched like a
    // broadcast; file-conflict and linked-activity overseer warnings still wake.
    const fyi = msgs.filter(m => m.from === "hub:duty" && String(m.text || "").startsWith("🤝 OVERSEER same-project-sessions"));
    const rest = msgs.filter(m => !fyi.includes(m));
    const direct = rest.filter(m => m.to === SESSION && shouldWake(m));
    const mentions = rest.filter(m => m.to === "all" && shouldWake(m));
    // #7766: a direct message that is STILL demoted to context tells its SENDER in one line, so a
    // dropped ask is visible instead of looking like a dead seat. Two demotions stay silent: the
    // sender's own wake:false, and kind:status chatter — this notice is itself kind status, so
    // answering one would loop. What remains today is the expired hub alert.
    const demotedSenders = new Set();
    for (const m of rest) {
      if (m.to !== SESSION || direct.includes(m) || m.wake === false || m.kind === "status") continue;
      const who = String(m.from || "");
      if (!who || who === SESSION || demotedSenders.has(who)) continue;
      demotedSenders.add(who);
      log(`\x1b[33mdirect message demoted to context\x1b[0m — telling ${who}`);
      api("/send", { from: SESSION, to: who, project: senderProjectOf(who) || PROJ, kind: "status",
        text: `ℹ️ ${SESSION} did not turn on your direct message — demoted to context: "${askedExcerpt(m)}". Re-send citing a card if it still needs a turn` }).catch(() => {});
    }
    // #6134: messages that do not earn a turn still become context, including direct acks.
    // #7430: stale hub alerts are shed HERE too, not only at boot — one that arrives already past
    // its TTL must not sit in every prompt until the next successful turn clears the batch.
    const batched = [...rest.filter(m => !direct.includes(m) && !mentions.includes(m)), ...fyi];
    const freshBatch = shedExpiredHubAlerts(batched, HUB_ALERT_TTL_MS);
    if (freshBatch.shed) log(`\x1b[33mshed ${freshBatch.shed} hub alert(s) already past the ${Math.round(HUB_ALERT_TTL_MS / 60000)}m TTL at queue time\x1b[0m`);
    pendingBcast.push(...freshBatch.kept);            // wake-policy: plain broadcasts batch, they don't wake
    const wakeCandidates = [...direct, ...mentions];
    // #6228: a wake naming an unlinked foreign project is dropped, with one report to the sender.
    // The hub's own agents (`hub:duty` et al.) are exempt: they speak for this hub's projects (#6301).
    const links = wakeCandidates.length ? await currentLinks() : [];
    const crossProject = wakeCandidates.filter(m => !String(m.from || "").startsWith("hub:") && !isLinkedProject(senderProjectOf(m.from), PROJ, links));
    for (const m of crossProject) {
      const sp = senderProjectOf(m.from) || "?";
      const reason = linksCache.readFailed
        ? "Project links couldn't be read from /policy; check hub access and retry."
        : `Link them first: trantor policy link ${PROJ} ${sp} --reason "<why>"`;
      log(`\x1b[33mcross-project wake dropped\x1b[0m — ${m.from} (${sp}): ${reason}`);
      api("/send", { from: SESSION, to: m.from, project: sp, kind: "status",
        text: `⛔ cross-project: ${SESSION} is ${PROJ}'s seat, not ${sp}'s — dropped without acting. ${reason}` }).catch(() => {});
    }
    const wake = wakeCandidates.filter(m => !crossProject.includes(m));
    if (!wake.length) { if (freshBatch.kept.length) { savePending(pendingWake, pendingBcast); log(`${freshBatch.kept.length} broadcast(s) batched (no wake) — ${pendingBcast.length} pending`); } await checkRetirement(); continue; }
    // Queue BEFORE running the turn, and persist immediately. Everything between here and a clean
    // exit 0 — the CLI dying, the machine losing power — now leaves a record of what this seat owes.
    stampWakeDelivery(wake);
    pendingWake.push(...wake);
    cardHolds.heard(wake);
    // A seat that works takes them all in, ten a turn; the cap is for one that cannot.
    if (pendingWake.length > PENDING_MAX && (deliveryFails || parkState || awaitingAsk || budgetStop)) {
      const dropped = pendingWake.splice(0, pendingWake.length - PENDING_MAX);
      log(`\x1b[31mundelivered queue overflowed — dropped ${dropped.length} oldest message(s)\x1b[0m`);
      await api("/send", { from: SESSION, to: "all", project: PROJ,
        kind: "status", text: `⚠️ ${SESSION} dropped ${dropped.length} undelivered message(s) — queue hit its ${PENDING_MAX} cap during a failure streak` }).catch(() => {});
    }
    pendingCursor = cursor;   // the queue saved here holds every message of this poll
    savePending(pendingWake, pendingBcast);
    const answer = awaitingAsk && await askAnswer(awaitingAsk, wake);
    if (answer) {
      log(`answer to ask #${awaitingAsk.id} landed — resuming with the contract re-attached`);
      awaitingAsk = null; askAnswerId = answer.id;
      // A replacement contract binds its own card. A cold runner has no session to resume.
      askReleased = Boolean(sessionCard && !owesReadContract(answer, SESSION));
      savePending(pendingWake, pendingBcast);
    }
    if (await refreshQuotaPark(!awaitingAsk)) { retryAt = 0; deliveryFails = 0; }
    if (!parkState?.trial) await answerParkedContracts(wake, pendingWake);
    if (awaitingAsk) { log(`holding for the answer to ask #${awaitingAsk.id} — ${wake.length} new message(s) queued behind it`); continue; }
    // #7914: a fresh waking DIRECT message to a parked seat is somebody asking for a turn now, so
    // it ends a bounded park instead of queueing behind the window; a mention or wake:false note
    // does not. An exhausted or auth park is a wall and stands anyway (#6134).
    const directWake = wake.filter(m => m.to === SESSION && m.wake !== false);
    // #10197: no-delivery owes the old contract, but its retry delay must not batch away
    // fresh contracts. Only actual CLI failures impose backoff on a new wake.
    if (noDeliveryRetry) {
      await unpark("new wake after no-delivery", wake);
      retryAt = 0; deliveryFails = 0; noDeliveryRetry = false;
    }
    if (parkState && !parkState.trial && directWake.length) {
      if (isBoundedPark(parkState.reason)) {
        await unpark(`direct message from ${directWake[0].from || "?"}`, directWake);
        retryAt = 0; deliveryFails = 0; cutChain = [];
      } else {
        log(`\x1b[33mparked (${parkState.reason}) — a direct message cannot clear this park; it holds until the reset or \`${REVIVE_COMMAND}\`\x1b[0m`);
      }
    }
    // Respect an active backoff: a new message during an outage joins the batch, it does not
    // reset the clock and hammer a CLI that is already failing.
    if (Date.now() < retryAt) { log(queuedWording(retryAt, parkState?.reason, AGENT, pendingWake.length, Date.now(), REVIVE_COMMAND)); continue; }
    await deliverWake();
    hubTroubles = 0;
    log("parked — waiting for the next message");
  } }

  // A hub cursor records a network claim, not a model read. A late hook, a timed-out MCP
  // result, or a bounded inbox page can claim messages the model never saw (#18521). Only
  // exact replies, completed contracts, or a rendered id followed by model output justify
  // suppressing a fresh turn. Late rendering without subsequent model output buys another turn.
  async function reconcileSessionReads(upToCursor) {
    try {
      const from = Math.max(upToCursor, handedBefore);
      const [inbox, recent, moves] = await Promise.all([
        api(`/inbox?session=${encodeURIComponent(SESSION)}&since=${from}&peek=1`),
        api("/recent?limit=200").catch(() => ({ messages: [] })),
        api(`/events?by=${encodeURIComponent(SESSION)}&type=moved&limit=200`).catch(() => ({ events: [] })),
      ]);
      const turnCompletedCards = (moves?.events || []).filter(e => ["testing", "done"].includes(e.to)).map(e => [e.taskId, e.ts]);
      const replies = (recent?.messages || []).filter(m => m.from === SESSION && Number(m.re) > 0
        && !["status", "receipt", "ask", "cancel"].includes(m.kind));
      const lastOutput = lastModelOutputAt({ driver: cli.pinned ? "opencode" : DRIVER, home: homedir(),
        cwd: TURN_DIR, sid, since: lastTurnStartedAt, transcriptDir: TRANSCRIPT_DIR, db: OC_DB });
      const shown = renderedBefore(ledgerPaths(SESSION, ""), Math.max(BOOT_TS, lastTurnStartedAt), lastOutput);
      const handled = (inbox?.messages || []).filter(m => {
        if (!(m.id > from) || m.from === SESSION || m.to !== SESSION || !shouldWake(m)
          || ["ack", "receipt"].includes(m.kind) || !(Number(m.ts) > BOOT_TS)) return false;
        const moved = turnCompletedCards.filter(row => row[1] >= m.ts).map(row => row[0]);
        if (owesReadContract(m, SESSION)) return !owesReadContract(m, SESSION, moved);
        return shown.has(Number(m.id)) || replies.some(reply => Number(reply.re) === Number(m.id) && reply.to === m.from && reply.ts >= m.ts);
      });
      if (!handled.length) return 0;
      for (const m of handled) seenLedger.push({ id: m.id, ts: Date.now(), completedCards: turnCompletedCards, handled: true });
      seenLedger = [...new Map(seenLedger.filter(e => e.id > upToCursor).map(e => [e.id, e])).values()].slice(-500);
      savePending(pendingWake, pendingBcast);
      log(`dedupe: handled message id(s) ${handled.map(m => `#${m.id}`).join(", ")} — reply, completed contract, or subsequent model output verified`);
      return handled.length;
    } catch { return 0; }
  }
  // #15362: a cancel with re = an owed id ends that entry and buys no turn itself. It wins wherever the two are:
  // both in one batch, the contract queued, or the cancel still on the hub. Resolves to the messages that are left.
  async function dropCancelled(fresh) {
    if (!fresh.some(m => m?.to === SESSION && isCancel(m))) return fresh;
    const owed = [...pendingWake, ...fresh.filter(m => !pendingWake.includes(m) && !alreadyRead(m))];
    const ids = cancelledOwedIds(fresh, owed, { session: SESSION, orchestrator: await orchestratorTarget() });
    if (!ids.size) return fresh;
    const over = m => ids.has(String(m.id)) || (m.to === SESSION && isCancel(m) && ids.has(String(m.re)));
    const gone = [...new Map(owed.filter(m => ids.has(String(m.id))).map(m => [m.id, m])).values()];
    for (const m of fresh.filter(over)) finished.add(m.id);
    pendingWake = pendingWake.filter(m => !over(m));
    if (!pendingWake.length) { awaitingAsk = null; deliveryFails = 0; if (!parkState) retryAt = 0; }
    savePending(pendingWake, pendingBcast);
    const text = owedDropNote(SESSION, gone.map(message => ({ message, reason: "cancelled by its sender" })), "on request");
    log(`\x1b[33m${text}\x1b[0m`);
    await api("/send", { from: SESSION, to: "all", project: PROJ, kind: "status", text }).catch(() => {});
    return fresh.filter(m => !over(m));
  }
  async function deliverWake() {
    restartForRelease();
    noDeliveryRetry = false;
    // #7756: captured and cleared HERE so an early return below never leaks the flag into a
    // later turn — only the turn the answer released reads it.
    const resumedAfterAsk = askReleased;
    askReleased = false;
    // #15362: a contract whose card closed while it waited (park, backoff, ask) ends here.
    const owedPrune = await pruneOwed(pendingWake, "before redelivery");
    if (owedPrune.dropped.length) {
      pendingWake = owedPrune.kept;
      savePending(pendingWake, pendingBcast);
      if (!pendingWake.length) { retryAt = 0; deliveryFails = 0; noDeliveryRetry = false; return; }
    }
    const onHub = await api(`/inbox?session=${encodeURIComponent(SESSION)}&since=${cursor}&peek=1`).then(r => r?.messages || [], () => []);
    await dropCancelled([...pendingWake, ...onHub.filter(m => m.from !== SESSION && !isReceipt(m))]);
    const ready = cardHolds.free(pendingWake);
    if (!ready.length) return;
    let wake = nextWakes(ready, askAnswerId);
    const settle = () => { pendingWake = pendingWake.filter(m => !wake.includes(m)); };   // only what this turn took on is over
    if (wake.length < ready.length) log(`${ready.length} messages wait, this turn takes ${wake.length} of them`);
    const dutyPlan = DUTY_NUDGES
      ? await claimDutyNudges({
        messages: wake,
        statePath: DUTY_NUDGE_STATE,
        owner: `${RUNNER_ID}:${TURN + 1}`,
        // #7430: pre-flight recipients (herdr + orch-sessions) so busy sessions plan as no-ops and
        // recipients with no local session go terminal — the prompt and the audit can no longer
        // disagree, and the seat is never ordered to make a nudge it cannot make.
        resolveRecipient: dutyRecipientResolver(),
        // /peer (singular) is the only endpoint that serialises deliveredUpTo; the cursor is monotonic,
        // so `>= id` means handed over. Best-effort: a missed nudge is worse than a redundant one.
        isDelivered: async ({ id, recipient }) => {
          if (!recipient || !/^\d+$/.test(String(id))) return false;
          const r = await api(`/peer?session=${encodeURIComponent(recipient)}`).catch(() => null);
          const upTo = Number(r?.deliveredUpTo || 0);
          return upTo > 0 && upTo >= Number(id);
        },
      })
      : { items: [], targets: [], owner: "" };
    // #11355: the shared pre-send ledger — the wake daemon stamps the same files, so of the two
    // orchestrator-wake nudgers exactly one send per unread id lands; skipped ids release this
    // path's claim and never reach the seat, so the existing consumed-without-a-wake branch fires.
    const dutyOwner = dutyPlan.owner;
    const skippedNudgeIds = [];
    for (const target of dutyPlan.targets) {
      const reserve = await reserveNudgeIds({ recipient: target.recipient, ids: target.ids, owner: dutyOwner });
      target.ids = reserve.allowed;
      skippedNudgeIds.push(...reserve.skipped.map(s => s.id));
    }
    if (skippedNudgeIds.length) {
      const skippedSet = new Set(skippedNudgeIds);
      dutyPlan.items = dutyPlan.items.filter(item => !skippedSet.has(item.id));
      dutyPlan.targets = dutyPlan.targets.filter(target => target.ids.length);
      await releaseDutyNudgeClaims({ ids: skippedNudgeIds, statePath: DUTY_NUDGE_STATE, owner: dutyOwner });
    }
    const claimedIds = new Set(dutyPlan.items.map(item => item.id));
    let wakeForTurn = DUTY_NUDGES
      ? wake.filter(message => {
        const escalation = dutyEscalations([message])[0];
        return !escalation || claimedIds.has(escalation.id);
      })
      : wake;
    if (!wakeForTurn.length) {
      settle();
      savePending(pendingWake, pendingBcast);
      log("duty escalation already nudged or reserved by another turn — consumed without a duplicate model wake");
      return;
    }
    // #11864: the pause lifts when its card moves on, and a newer contract for another card beats
    // the stale messages that still cite the paused one.
    if (budgetStop) {
      const { status, events } = await pausedCardState(budgetStop.card);
      const bp = budgetPause({ paused: budgetStop, status, messages: cardHolds.free(pendingWake), session: SESSION, events });
      if (bp.action === "lift") {
        log(`#${budgetStop.card} moved (now ${status || "?"}) — token-budget pause lifted`);
        budgetStop = null; budgetRetryAt = 0; cardTokens = 0; cardCommits = 0;
      } else if (bp.action === "bind") {
        log(`#${budgetStop.card} is paused over its token budget — serving the newer contract for #${bp.card}, dropping ${bp.drop.length} stale message(s)`);
        pendingWake = pendingWake.filter(m => !bp.drop.includes(m));
        wake = wakeForTurn = nextWakes(cardHolds.free(pendingWake));
        savePending(pendingWake, pendingBcast);
      }
    }
    let wakeCapped, bcastCapped;
    try {
      wakeCapped = capWake(wakeForTurn, undefined, TURN_DIR);
      bcastCapped = capBcast(pendingBcast, undefined, TURN_DIR);
    }
    catch (error) {
      // No partial contract reaches the seat; the durable queue remains owed.
      savePending(pendingWake, pendingBcast);
      retryAt = Date.now() + RETRY_MS[0];
      log(`cannot save full bus messages: ${error.message}; holding ${wakeForTurn.length} message(s) for retry`);
      return;
    }
    const wakeFilesText = wakeCapped.filesText + bcastCapped.filesText;
    const wakeText = wakeCapped.text
      ? `${wakeForTurn.length > 1 ? BUS_MESSAGES : BUS_MESSAGE}\n${wakeCapped.text}\n`
      : "";
    const ctxText = bcastCapped.text
      ? `\nFYI broadcasts since your last turn (context only):\n${bcastCapped.text}\n`
      : "";
    // Say plainly that this is a second look. Without it the model re-reads an old escalation as
    // brand new and can redo work it already half-did before the turn died.
    const againText = deliveryFails || brakes
      ? `\n(REDELIVERY, attempt ${deliveryFails + brakes + 1} — an earlier turn failed before acting on ${wakeForTurn.length > 1 ? "these" : "this"}. Check what you already did before repeating it.)\n`
      : "";
    await loadLessons();
    const { rulesText: seatRules, lessons } = turnContract(LESSONS_RAW, wakeCapped.text + " " + bcastCapped.text);
    const trigger = wakeForTurn.some(m => m.to === SESSION) ? "direct message" : "@mention";
    // Who is owed an answer, captured BEFORE the turn: pendingWake is cleared on success. The id is
    // the NEWEST wake this runner holds for that assigner (#6987): append order means first-wins
    // threaded the receipt onto a PREVIOUS turn's id — the original contract, not the answer that
    // released this turn — which kept the contract reading WAITING while the stop hook chased.
    const assigners = [];
    for (const m of wakeForTurn.flatMap(owedRows)) {
      if (!m.from) continue;
      const held = assigners.find(a => a.from === m.from);
      if (held) { held.id = m.id; held.ids.push(m.id); }
      else assigners.push({ from: m.from, id: m.id, ids: [m.id] });
    }
    const asked = askedExcerpt(wakeForTurn[0]);
    const tStart = Date.now();
    // #6134: ONE SESSION PER CARD; a different card starts a fresh CLI session and the seat is told.
    // #7061: bound by SHAPE, not position, so an order opening with what shipped binds the right card.
    // #7763: a message-card (or phantom) citation never binds — the seat's own newest card does.
    // #10824: the binding is the SERVED contract's; #7756's answer-released turn keeps the held card.
    const wakeCards = new Map();
    const card = resumedAfterAsk ? sessionCard : await resolveWakeCard(wakeForTurn, { session: SESSION, cards: wakeCards });
    // #7754: a `base:` sha this worktree cannot resolve after fetching is never worked from origin/main — the card
    // goes to blocked, the assigner is told, and no model turn is spent. The check keeps the id the
    // served contract cites: #7763's rebinding covers confirmed message-card ids only, never a
    // card cited in the text, so the unresolvable-base branch blocks the cited card.
    const baseCard = card || servedContractCard(wakeForTurn, { session: SESSION });
    const cardMessages = wakeForTurn.filter(m => servedContractCard([m], { session: SESSION }) === card);
    const baseSender = contractSender(cardMessages.length ? cardMessages : wakeForTurn, { session: SESSION });
    let statedBase = contractBase(wakeForTurn);
    // Repairs belong to the checked commits, not a historical base in a card note.
    const repairs = !statedBase && wakeForTurn.some(m => m.kind === CHECKS_KIND && m.card === card);
    // #19011: the question itself was refused, so the contract waits without one and its sender hears why, once.
    const holdRefused = async (to, re, refusal) => {
      const task = await cardHolds.readCard(card);
      const foreign = !!task && task.assignee !== SESSION;
      if (foreign && sessionCard === task.id) await janitorStop("card reassigned", task.id);
      const why = foreign ? foreignCard(card) : `card #${card}: ${refusal.message}`;
      const news = cardHolds.add({ card, to, messages: wakeForTurn, foreign });
      savePending(pendingWake, pendingBcast);
      log(`holding contract #${card} without a question (${refusal.message}); branch unchanged`);
      await registerStatus(foreign ? foreignStatus(card) : `waiting: ${why}`.slice(0, 200), { phase: "held", phaseSince: Date.now() });
      if (!news.length) return;
      const next = foreign ? "Assign it to me and I start by myself" : "I ask again by myself";
      const notice = { from: SESSION, to, project: PROJ, kind: "alert",
        text: quoteOrder(redactKeys(`⏸ ${why}, so I can't start on it. ${next}. To withdraw it, cancel message #${re || news[0]}. It also states no base: <sha>.`)) };
      if (re) notice.re = re;
      const { status, json } = await outbox.post(notice);
      if (status >= 400) log(`the sender could not be told: ${json?.error || `status ${status}`}`);
      cardHolds.told(card, news, Number(json?.id) || 0);
    };
    const holdForBase = async reason => {
      const to = baseSender || await orchestratorTarget();
      const re = assigners.find(a => a.from === to)?.id;
      if (!to) return holdRefused("all", 0, new Error("there is no sender or orchestrator to ask for the base"));
      const question = { from: SESSION, to, project: PROJ, kind: "ask",
        text: `❓ ask on #${card}: ${reason} The seat branch is unchanged. Which base: <sha> should this contract use?` };
      if (re) question.re = re;
      let sent;
      try { sent = await api("/send", question); }
      catch (error) {
        if (!lastingRefusal(error)) throw error;
        return holdRefused(to, re, error);
      }
      if (!sent?.id) throw Object.assign(new Error(`base question for #${card} was not acknowledged`), { fromHub: true });
      awaitingAsk = { id: sent.id, to };
      // No CLI has started this contract. Its answer must bind a fresh session.
      sessionCard = 0; sid = null;
      saveSeat({ card: 0, sid: "" });
      savePending(pendingWake, pendingBcast);
      log(`holding contract #${card} for base answer to ask #${sent.id}; branch unchanged`);
    };
    if (!statedBase && card && !repairs) {
      let task;
      try {
        task = wakeCards.get(card) || (await api(`/card?project=${encodeURIComponent(PROJ)}&id=${card}`)).task;
        if (!task) throw new Error("card unavailable");
      } catch (error) {
        // Retry a transient outage once, then persist a question instead of silently polling forever.
        const key = `${card}:${wakeForTurn.map(m => m.id).join(",")}`;
        if (baseReadFailure === key) {
          await holdForBase("The hub could not provide the card's base notes after a retry. Restore card access and reply, or state an explicit base.");
          baseReadFailure = null;
        } else {
          baseReadFailure = key;
          retryAt = Date.now() + RETRY_MS[0];
          savePending(pendingWake, pendingBcast);
          log(`holding contract #${card}: card read failed; retrying (${error.message})`);
        }
        return;
      }
      baseReadFailure = null;
      statedBase = cardContractBase(task.log, {
        sender: baseSender,
        orchestrator: await orchestratorTarget(), session: SESSION,
      });
    }
    const recentCardCommits = card && !statedBase
      ? gitOut(["log", "-5", "--format=%s%n%b"], TURN_DIR)
      : "";
    // #17851: a failed check is about the commits on this branch, so it never moves the branch.
    const alignForContract = !repairs && shouldAlignForContract(card, statedBase, sessionCard, recentCardCommits);
    const base = statedBase || originMainHead(!card || alignForContract);
    // #18896: squashed work is absent by SHA but arrived when its card is done.
    // Audit before alignment, including harvest writes; unknown state keeps the branch.
    if (!statedBase && IN_SEAT_WORKTREE && card && alignForContract) {
      const main = base || gitOut(["rev-parse", "--verify", "--quiet", "refs/heads/main^{commit}"], TURN_DIR);
      const reasons = new Set();
      const states = new Map();
      const inspected = new Set();
      if (!main) reasons.add("main cannot be resolved");
      for (const ref of main ? ["HEAD", `refs/heads/seat/${PERSONA}`] : []) {
        const runGit = args => spawnSync("git", args, {
          cwd: TURN_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8000,
        });
        const commits = runGit(["log", "--format=%H%x1f%s%x1f%(trailers:only)%x1e", `${main}..${ref}`]);
        const cherry = runGit(["cherry", main, ref]);
        if (commits.status !== 0 || cherry.status !== 0) {
          reasons.add("the seat commits cannot be checked");
          continue;
        }
        const arrived = new Set(String(cherry.stdout).split("\n").filter(line => line.startsWith("- ")).map(line => line.slice(2).trim()));
        for (const row of String(commits.stdout).split("\x1e").filter(row => row.trim())) {
          const [sha, subject, trailers] = row.trim().split("\x1f");
          if (arrived.has(sha) || inspected.has(sha)) continue;
          inspected.add(sha);
          const ids = [...new Set([
            ...Array.from(subject.matchAll(/#(\d+)\b/g), match => Number(match[1])),
            ...Array.from((trailers || "").matchAll(/^(?:Trantor-)?Card:\s*#?(\d+)\b/gim), match => Number(match[1])),
          ])];
          if (!ids.length) reasons.add(`commit ${sha.slice(0, 7)} names no card`);
          for (const id of ids) {
            if (!states.has(id)) {
              const reply = await api(`/card?project=${encodeURIComponent(PROJ)}&id=${id}`).catch(() => null);
              states.set(id, reply?.task?.id === id ? reply.task.status : "");
            }
            const status = states.get(id);
            if (status !== "done") reasons.add(status
              ? `your work on #${id} isn't finished on the board (${status})`
              : `the hub cannot say whether your work on #${id} is finished`);
          }
        }
      }
      if (reasons.size) {
        await holdForBase(`No base was stated in the contract or its trusted card notes: ${[...reasons].join("; ")}.`);
        return;
      }
    }
    // #17384: fetch the advertised default branch even when the base object is already local.
    let originDefaultHead = "";
    let originFetchFailed = false;
    if (statedBase && IN_SEAT_WORKTREE && card && alignForContract) {
      const fetched = spawnSync("git", ["fetch", "-q", "origin",
        "+refs/heads/*:refs/remotes/origin/*", "+HEAD:refs/trantor/origin-default"],
      { cwd: TURN_DIR, stdio: "ignore", timeout: 20000 });
      if (fetched.status === 0) originDefaultHead = gitOut(["rev-parse", "refs/trantor/origin-default"], TURN_DIR);
      else originFetchFailed = !!gitOut(["remote", "get-url", "origin"], TURN_DIR);
    }
    let baseMissing = base && baseCard && !resolvesHere(base);
    if (baseMissing && statedBase) {
      // #15745: another machine may have received the contract before fetching its base.
      spawnSync("git", ["fetch", "-q", "origin"], { cwd: TURN_DIR, stdio: "ignore", timeout: 20000 });
      baseMissing = !resolvesHere(base);
    }
    if (baseMissing) {
      const text = `cannot resolve base ${base} in ${TURN_DIR} (git cat-file -e failed; ${statedBase ? "git fetch origin was tried" : "origin/main fetch was tried"}) — #${baseCard} moved to blocked; push or fetch that sha, or name one this worktree can reach`;
      log(text);
      await api("/task/update", { id: baseCard, status: "blocked", note: text, by: SESSION }).catch(() => {});
      const owed = assigners.map(a => a.from).filter(f => f && f !== SESSION);
      for (const to of (owed.length ? owed : ["all"]))
        await outbox.post({ from: SESSION, to, text, project: PROJ, kind: "alert" });
      settle();
      savePending(pendingWake, pendingBcast);
      return;
    }
    let aligned = null;
    if (base && IN_SEAT_WORKTREE && card && alignForContract) {
      aligned = originFetchFailed
        ? { ok: false, reason: "could not fetch origin default branch; seat left unchanged" }
        : alignSeatWorktree({ dir: TURN_DIR, project: PROJ, agent: PERSONA, base, originDefaultHead, followUp: card === sessionCard });
    }
    // #15901: a stated base must be in HEAD before the CLI can discover it is stale.
    const alignmentRefused = aligned && !aligned.ok;
    const headLacksBase = statedBase && spawnSync("git", ["merge-base", "--is-ancestor", statedBase, "HEAD"],
      { cwd: TURN_DIR, stdio: "ignore", timeout: 8000 }).status !== 0;
    if (alignmentRefused || headLacksBase) {
      const reason = alignmentRefused ? `alignment refused: ${aligned.reason}`
        : !card ? "no card bound to this wake"
        : !IN_SEAT_WORKTREE ? "not in its seat worktree"
        : !alignForContract ? "alignForContract false"
        : "aligned but HEAD still lacks the base";
      const head = gitOut(["rev-parse", "HEAD"], TURN_DIR) || "(unresolved)";
      const text = `cannot start turn for ${baseCard ? `#${baseCard}` : "(unbound card)"}: ${reason}; base ${base}; head ${head}; worktree ${TURN_DIR}`;
      log(text);
      if (baseCard) await api("/task/update", { id: baseCard, status: "blocked", note: text, by: SESSION }).catch(() => {});
      const owed = assigners.map(a => a.from).filter(f => f && f !== SESSION);
      for (const to of (owed.length ? owed : ["all"]))
        await outbox.post({ from: SESSION, to, text, project: PROJ, kind: "alert" });
      settle();
      savePending(pendingWake, pendingBcast);
      return;
    }
    if (aligned?.parked) {
      const notice = `saved unharvested seat commits at ${aligned.parked} before aligning #${card} to ${base}`;
      log(notice);
      const owed = assigners.map(a => a.from).filter(f => f && f !== SESSION);
      for (const to of (owed.length ? owed : ["all"]))
        await outbox.post({ from: SESSION, to, text: notice, project: PROJ, kind: "alert" });
    }
    const baseText = (base ? `\n${baseLine(base)}\n${aligned?.merged ? mergedNote : ""}` : "") + await seatChecks.turnStarts(card);   // #17871: also marks where the work starts
    // #6289: the session SHAPE (fresh vs resume) reads the served contract's raw citation — a wake
    // whose card the board lacks still opens fresh, never a bare resume of the kickoff's CLI.
    // #10824: the LABEL is the binding, 0 included — a wake that binds nothing labels its turn 0
    // and never inherits the previous contract's card (#10197's judge then reads the right card).
    const sessionCardForTurn = card || baseCard;
    const newCard = !resumedAfterAsk && sessionCardForTurn > 0 && sessionCardForTurn !== sessionCard;
    // #11855: the armed card's next wake starts a fresh session that reads the handoff note.
    const capFresh = !resumedAfterAsk && !!capArmed && capArmed.card === sessionCardForTurn;
    const fresh = newCard || capFresh;
    // #11559: a pause rides the card, not the seat — a contract for a DIFFERENT card lifts it
    // (and resets the counter with the fresh session below); the paused card itself never buys
    // another CLI session. The wake stays owed and retries on a long clock, so the orchestrator
    // sees the pause, not a silent seat.

    // #13474: never run a metered provider under a subscription label (or any model off its label).
    // A `trantor swap` (CREW_SWAP_DRIVER) is the operator choosing another provider on purpose.
    const mismatch = process.env.CREW_SWAP_DRIVER ? null : providerMismatch(AGENT, MODEL);
    if (mismatch) {
      const why = `label ${mismatch.label} but the live model is ${mismatch.model} (expected ${mismatch.expected}, got ${mismatch.actual})`;
      log(`\x1b[31mturn refused: ${why}\x1b[0m`);
      const first = !parkAnnounced;   // one message per episode, not one per redelivery
      retryAt = await parkSeat("label-mismatch", pendingWake.length, 0, { evidence: why, assigners });
      if (first) await notifyAssigners(assigners,`⛔ your contract is PARKED on ${SESSION} (label-mismatch: ${why}) · asked: "${asked}"`);
      return;
    }
    if (budgetStop && sessionCardForTurn > 0 && sessionCardForTurn === budgetStop.card) {
      log(`\x1b[33mqueued — #${budgetStop.card} is over its token budget (${budgetStop.tokens} ≥ ${CARD_TOKEN_BUDGET}); paused until the card moves: \`${budgetRelease(budgetStop.card)}\`\x1b[0m`);
      budgetStop = await markPause(budgetStop);
      // #15653: the hold was a terminal line only — the orchestrator read "working". Say it on the
      // bus ONCE per held batch (state, not repeats) and in the seat's status row.
      await registerStatus(budgetHeldStatus(budgetStop.card), { phase: "held", phaseSince: Date.now() });
      const heldKey = heldNoticeKey(budgetStop.card, wakeForTurn);
      if (budgetStop.noticed !== heldKey) {
        budgetStop = { ...budgetStop, noticed: heldKey };
        const notice = budgetHeldNotice({ session: SESSION, card: budgetStop.card, tokens: budgetStop.tokens, ceiling: CARD_TOKEN_BUDGET });
        await notifyAssigners(assigners, notice);
        const orch = await orchestratorTarget();
        if (orch && orch !== SESSION && !assigners.some(a => a.from === orch)) await outbox.post({ from: SESSION, to: orch, text: notice, project: PROJ, kind: "alert" });
      }
      budgetProbeAt = Date.now() + BUDGET_PROBE_MS;
      // Pace only the SELF-redelivery path (a non-empty queue with retryAt=0 would otherwise
      // hot-loop this branch and starve the poll): budgetRetryAt gates that line alone. A new
      // contract delivered by the poll never waits on it — a different card lifts the pause.
      budgetRetryAt = Date.now() + BUDGET_RETRY_MS;
      return;
    }
    if (budgetStop && newCard) { budgetStop = null; budgetRetryAt = 0; }
    if (newCard) { cardTokens = 0; cardCommits = 0; cardStartedAt = Date.now(); }
    sessionCard = card;
    const cited = [...new Set(wakeForTurn.flatMap(m => cardRefs(m.text)))];
    const capPointer = capFresh ? capPointerLine(sessionCardForTurn) : "";
    if (capFresh) capArmed = null;
    const freshText = capPointer + (newCard
      ? `\n(FRESH SESSION for card #${card} — you are not the session that worked earlier cards and you remember none of them. Read your card first: relay_board with card:${card}.)\n`
      // A wake naming several cards used to leave the seat guessing which one the machine believed
      // — the prompt named two and committed to neither. Say it, even when the session continues.
      : (card && cited.length > 1
        ? `\n(This turn is card #${card} — the wake cites ${cited.length} cards; the rest are context.)\n`
        : ""));
    const prompt = composedTurn({
      wakeText, wakeCapped, bcastCapped, ctxText, againText: againText + freshText + baseText + dutyNudgeDirective(dutyPlan),
      tailText: "\nAct on what's addressed to you, then end your turn.\n\n",
      rulesText: seatRules, lessons,
    });
    const stopDutyNudgeWatcher = startDutyNudgeWatcher(dutyPlan, tStart);
    let ec;
    turnAsk = null;   // #7756: the judge reads THIS turn's ending, never a previous turn's ask
    lastNoDelivery = false; lastNoDeliveryStatus = "";   // #10197: runTurn judges THIS turn only
    const stateStep = !stateSkip("wake", card);
    const turnOrch = await orchestratorTarget();
    try {
      ec = stateStep
        ? await stateTurn({
          card, trigger: deliveryFails ? `${trigger} (redelivery)` : trigger, assigners, orchestrator: turnOrch,
          // The observation is everything that CHANGED since the last step — the wake, the
          // broadcasts, the redelivery note, and any rejection the last step earned. None of it
          // may reach the preamble, or the prefix stops being byte-identical and the cache claim
          // dies quietly (§4.6).
          observation: [wakeFilesText, stateObservation, wakeText, ctxText, againText + freshText + baseText].filter(Boolean).join("\n"),
        })
        : await runTurn(prompt, fresh, deliveryFails ? `${trigger} (redelivery)` : trigger, { judgeOutcome: askJudge, assigners, orchestrator: turnOrch });
    }
    finally { stopDutyNudgeWatcher(); }
    await unmerged?.turnEnded().catch(error => log(`unmerged report failed: ${error.message}`));
    const secs = Math.round((Date.now() - tStart) / 1000);
    const braked = brakes;
    brakes = 0;
    const trial = !!parkState?.trial;
    if (trial && !ec) await unpark("a turn ran", wakeForTurn);
    // #13474: enforced on EVERY turn ending, failed ones included (the burn came from failing turns
    // the old exit-0-only check never saw). One note and one message per episode: budgetStop latches.
    const burn = burnVerdict({ card: sessionCard, tokens: cardTokens, commits: cardCommits, ceiling: CARD_TOKEN_BUDGET, agent: AGENT, stopped: !!budgetStop });
    if (burn) {
      budgetStop = { card: sessionCard, tokens: cardTokens };
      log(`\x1b[33m${burn.text}\x1b[0m`);
      saveWipLogged("burn ceiling");
      await api("/task/update", { id: sessionCard, note: burn.note, by: SESSION }).catch(() => {});
      budgetStop = await markPause(budgetStop);   // after our own note: only a LATER move releases
      await registerStatus(budgetHeldStatus(sessionCard), { phase: "held", phaseSince: Date.now() });
      await notifyAssigners(assigners, burn.text);
      const orch = await orchestratorTarget();
      if (orch && orch !== SESSION && !assigners.some(a => a.from === orch)) await outbox.post({ from: SESSION, to: orch, text: burn.text, project: PROJ, kind: "alert" });
      if (ec) {   // the failure ladder would park and message a second time
        budgetRetryAt = Date.now() + BUDGET_RETRY_MS;
        savePending(pendingWake, pendingBcast);
        lastTurnAt = Date.now();
        return;
      }
    }
    let skippedNudges = [];
    if (!ec && dutyPlan.items.length) {
      const observedIds = observedDutyNudgeIds(TRANSCRIPT_DIR, tStart);
      const audit = await auditDutyNudges({
        plan: dutyPlan,
        observedIds,
        statePath: DUTY_NUDGE_STATE,
        reportFailure: async target => {
          const ids = target.ids.map(id => `#${id}`).join(", ");
          await api("/duty/failure", {
            recipient: target.recipient,
            project: target.project,
            kind: "skipped-nudge",
            detail: `duty turn ended without a SendMessage socket nudge for new undelivered ids ${ids}`,
          }).catch(() => {});
        },
      });
      skippedNudges = audit.missing;
      // #11355: the ledger mirrors the claim release — a duty turn that ended without the send
      // must not silence the wake daemon for the TTL.
      for (const target of audit.missing) {
        await releaseNudgeIds({ recipient: target.recipient, ids: target.ids, owner: dutyOwner });
      }
    }
    if (!ec && skippedNudges.length) {
      deliveryFails++;
      // #7430: re-queue ONLY the messages whose escalation id went missing. Saving the whole batch
      // is what grew the pending queue (22 -> 27) while every turn exited 0: handled alerts must
      // not ride the redelivery backoff behind the one id that still owes a nudge.
      const requeued = requeueMissingWakeMessages(wake, skippedNudges);
      const handled = wake.length - requeued.length;
      if (requeued.length) { settle(); pendingWake = [...requeued, ...pendingWake]; }   // never retry an empty queue
      savePending(pendingWake, pendingBcast);
      const wait = RETRY_MS[Math.min(deliveryFails - 1, RETRY_MS.length - 1)];
      retryAt = Date.now() + wait;
      const ids = skippedNudges.flatMap(target => target.ids).map(id => `#${id}`).join(", ");
      log(`\x1b[31mduty turn skipped mandatory socket nudge(s) ${ids} — recorded failure; retrying in ${Math.round(wait / 1000)}s\x1b[0m`);
      if (handled > 0) log(`${handled} already-handled message(s) consumed instead of redelivered`);
      lastTurnAt = Date.now();
      return;
    }
    if (ec && lastPermissionReject && sessionCard > 0) {
      const text = `⛔ permission rejected: ${lastPermissionReject.tool} on #${sessionCard} · ${lastPermissionReject.evidence} · card moved to blocked; wake stays owed`;
      savePending(pendingWake, pendingBcast);
      await api("/task/update", { id: sessionCard, status: "blocked", note: text, by: SESSION }).catch(() => {});
      const renewed = sameParkEpisode("permission-rejected");   // #13949: once per episode
      retryAt = await parkSeat("permission-rejected", pendingWake.length, 0, { announce: false, assigners });
      if (!renewed) await notifyAssigners(assigners, text);
      lastTurnAt = Date.now();
      return;
    }
    const refusal = ec && !lastTurnCut && !runTurn.memoryFailure
      ? await refusals.settle({ exit: ec, text: lastErrText, trigger, assigners, asked, card: sessionCard }) : null;
    if (refusal?.reason === "refused") {
      saveWipLogged("turn refused");
      settle(); askAnswerId = 0;
      pendingBcast = []; deliveryFails = 0; retryAt = 0; noDeliveryRetry = false;
      savePending(pendingWake, pendingBcast);
      await unpark("the provider answered", wakeForTurn);
      await reportHealthy();
      writeTurnState(PERSONA, PROJ, { phase: "idle", since: Date.now() });
      await registerStatus("idle", { phase: "idle", phaseSince: Date.now() });
      lastTurnAt = Date.now();
      return;
    }
    let reason = "";
    let brake = null;
    if (ec) {
      reason = lastTurnStalled ? "stalled" : refusal?.reason || classify(ec);
      if (reason === "rate-limited") {
        brake = await readBrake(braked);
        if (!brake.wait) reason = "exhausted";
      }
    }
    if (brake?.wait) {
      // Not a failure of this seat: no DOWN, no park, no swap offer. Whoever asked hears it once.
      const text = brakeText(brake);
      brakes = braked + 1; deliveryFails = 0; noDeliveryRetry = false;
      retryAt = Date.now() + brake.wait;
      savePending(pendingWake, pendingBcast);
      saveWipLogged("too many requests");
      if (parkState) await unpark("the plan has quota again", wakeForTurn);
      writeTurnState(PERSONA, PROJ, { phase: "idle", since: Date.now() });
      await registerStatus(`waiting · ${text}`, { phase: "held", phaseSince: Date.now() });
      cmuxStatus("waiting", "#8a94a6", "robot"); herdrAgent("idle");
      log(`\x1b[33m${text}; ${pendingWake.length} message(s) stay owed\x1b[0m`);
      if (!braked) await notifyAssigners(assigners, `⏳ ${SESSION}: ${text} · asked: "${asked}"`);
      lastTurnAt = Date.now();
      return;
    }
    if (ec) {
      deliveryFails++;
      // A watchdog cut starts as stalled: output alone cannot prove quota exhaustion.
      // A spent balance can; otherwise keep the existing stall retry policy.
      let quotaReset = 0;
      let balanceQuota = false;
      if (reason === "empty-output" || reason === "stalled") {
        // The watchdog signal says why the process ended, not why the provider went silent.
        const rows = runTurn.quotaRows || await balanceRows();
        reason = reasonWithBalances(reason, rows);
        // The rows that just proved the plan is spent also carry when it lifts — a park that names
        // the reset is a wait, a park that cannot is a seat the operator has to remember by hand.
        if (reason === "exhausted") {
          quotaReset = resetByBalance(rows, quotaSeat());
          balanceQuota = true;
        }
      } else if (reason === "exhausted" && !parseResetAt(lastErrText)) {
        // #15489: a weekly wall names no reset time; the balances row's spent window carries it, so
        // the park waits for that window to end instead of holding until `trantor up`.
        quotaReset = resetByBalance(brake?.rows || await balanceRows(), quotaSeat());
      }
      savePending(pendingWake, pendingBcast);
      if (reason === "crashed" && lastFailureTail && sessionCard > 0) {
        const note = `turn failed with an unrecognized error (exit ${ec}); redacted stderr tail:\n${lastFailureTail.slice(-1600)}`;
        await api("/task/update", { id: sessionCard, note, by: SESSION }).catch(() => {});
      }
      if (!balanceQuota && !(reason === "exhausted" && (sessionCard || trial))) await reportFailure(ec, "message", pendingWake.length, reason, wakeForTurn);
      // #6289: TWO consecutive failed turns on one contract PARK the seat — "stalled" for a
      // silent chain (#7752), time-box when the chain died to cuts, api-error otherwise —
      // holding the queue until `trantor up`.
      const parkReason = PARKING_REASONS.has(reason) ? reason : (lastTurnStalled ? "stalled" : (lastTurnCut ? "time-box" : "api-error"));
      // #7914: the park owes its evidence — which turns the box killed, their exits, the box that
      // ended them — whatever rung fired it. The THRESHOLD is #6289's and stays #6289's: a chain
      // retries once and the second failed chain parks, never the first (its drill B pins that).
      // #13474: a silent stall also says why, in the park notice and the retry notice alike.
      const stallWhy = reason === "stalled" ? ` · probable cause: ${stallCause({ text: lastErrText })}` : "";
      const evidence = (balanceQuota ? "probable cause: quota — seat provider balance is exhausted" : "") || runTurn.memoryFailure?.evidence || (cutChain.length >= CUT_CHAIN_PARK_MIN ? cutChainEvidence(cutChain) : "")
        || (reason === "exhausted" ? quotaEvidence(lastErrText) : "");
      if (PARKING_REASONS.has(reason) || deliveryFails >= 2) {
        const renewed = sameParkEpisode(parkReason);   // #13949: a window-lift retry re-parking
        retryAt = await parkSeat(parkReason, pendingWake.length, quotaReset, { evidence, assigners, announce: !balanceQuota && !(reason === "exhausted" && sessionCard) });
        if (trial && renewed) await answerParkedContracts(wakeForTurn, pendingWake);   // the wait goes on; only a sender who has not heard yet is told
        if (reason === "exhausted" && sessionCard) {
          const moved = await continueExhaustedCard(wakeForTurn);
          if (moved?.ok) {
            const ids = new Set(moved.moved || []);
            pendingWake = pendingWake.filter(m => !ids.has(m.id) && m.card !== sessionCard);
            awaitingAsk = null; sessionCard = 0; sid = null;
            parkState.held = pendingWake.length;
            persistPark();
            savePending(pendingWake, pendingBcast);
          }
        }
        // RUNNER_PARK_MAX_MS is set only by `trantor duty up` (launchd keepalive): past the ceiling,
        // exit so the supervisor restarts clean. Unsupervised seats stay parked; exiting would kill them.
        const parkMax = Number(process.env.RUNNER_PARK_MAX_MS || 0);
        if (parkMax > 0) {
          const wakeIn = Math.max(0, Math.min(retryAt - Date.now(), parkMax));
          log(`\x1b[33msupervised seat: exiting in ${Math.round(wakeIn / 1000)}s so the keepalive restarts it clean\x1b[0m`);
          setTimeout(() => {
            log("parked past the ceiling — exiting for the keepalive to relaunch");
            process.exit(0);   // 0, not 1: this is a deliberate hand-off, not a crash
          }, wakeIn).unref?.();
        }
        // #7914: what the park is, when it lifts, and the evidence it rests on — in the message
        // that reaches the one who is actually blocked, not only in the card log they never read.
        // #13949: once per episode — the retries inside it are state, not events.
        const lifts = parkLifts();
        if (!renewed && !(reason === "exhausted" && parkState?.continuation)) {
          // The lift time goes BEFORE the evidence: the transport caps the line, and what the reader
          // has to act on must never be the part that gets eaten.
          await notifyAssigners(assigners,
            reason === "stalled"
              ? `⛔ your contract is PARKED on ${SESSION} (stalled: two turns silent for the whole watchdog window)${lifts}${stallWhy} · asked: "${asked}"`
              : `⛔ your contract is PARKED on ${SESSION} (${parkReason})${lifts}${evidence ? ` · ${evidence}` : ""} · asked: "${asked}"`);
        }
        lastTurnAt = Date.now();
        return;
      }
      const wait = RETRY_MS[Math.min(deliveryFails - 1, RETRY_MS.length - 1)];
      retryAt = Date.now() + wait;
      // The room hears the broadcast above; the one who is actually blocked hears it directly.
      await notifyAssigners(assigners,
        reason === "stalled"
          ? `🫥 your contract STALLED on ${SESSION} (no output for the whole watchdog window; ended at the window, not the box)${stallWhy} · wake stays owed · retrying in ${Math.round(wait / 1000)}s · asked: "${asked}"`
          : `⚠️ your contract FAILED on ${SESSION} (exit ${ec}, ${reason}) · retrying in ${Math.round(wait / 1000)}s · asked: "${asked}"`);
      log(`\x1b[31m${pendingWake.length} message(s) still UNDELIVERED — next attempt in ${Math.round(wait / 1000)}s\x1b[0m`);
    } else if (turnAsk) {
      // #7756: a clean exit that ASKED is not "done". The wake stays owed — queued on disk with
      // the ask's id, so a restart keeps holding — and the failure ladder never sees it. The
      // assigner is NOT notified here: the kind:ask message itself is already that notification.
      awaitingAsk = turnAsk; turnAsk = null;
      deliveryFails = 0; retryAt = 0; noDeliveryRetry = false;
      savePending(pendingWake, pendingBcast);
      await reportHealthy();
      log(`turn asked its assigner — holding the contract until ask #${awaitingAsk.id} is answered`);
    } else if (lastNoDelivery) {
      // #10197: the turn exited 0 but DELIVERED NOTHING on its card — no new commit, the card
      // still short of testing/done. "⚠ no commit" is not a receipt, so the sender's ledger keeps
      // the contract owed; the queue is kept and the ladder retries — a second no-delivery
      // attempt parks, exactly like the empty-turn ladder it sits beside.
      deliveryFails++;
      noDeliveryRetry = true;
      savePending(pendingWake, pendingBcast);
      const still = lastNoDeliveryStatus || "unresolved";
      if (deliveryFails >= 2) {
        // #13949: every window-lift retry inside the episode re-parks HERE. The one notice went
        // out when the episode started; these retries are state, never another DM.
        const renewed = sameParkEpisode("no-delivery");
        retryAt = await parkSeat("no-delivery", pendingWake.length, 0, { assigners });
        if (!renewed) await notifyAssigners(assigners,
          `⛔ your contract is PARKED on ${SESSION} (no-delivery: two exit-0 turns with no commit and card #${sessionCard} unmoved)${parkLifts()} · asked: "${asked}"`);
        lastTurnAt = Date.now();
        return;
      }
      const wait = RETRY_MS[Math.min(deliveryFails - 1, RETRY_MS.length - 1)];
      retryAt = Date.now() + wait;
      log(`\x1b[33mno commit, card #${sessionCard} still ${still} — wake not consumed, ${pendingWake.length} message(s) stay owed; retrying in ${Math.round(wait / 1000)}s\x1b[0m`);
      await notifyAssigners(assigners,
        `⚠ no commit, card #${sessionCard} still ${still} on ${SESSION} (exit 0, ${secs}s) · asked: "${asked}"`);
    } else if (lastEmptyTurn) {
      // #7759: the turn exited 0 but was HOLLOW — a banner is not work. The wake is NOT
      // consumed: the queue is kept and the ladder retries, and the assigner hears EMPTY,
      // never "done". Second hollow attempt in a row parks the seat, like a failed turn.
      deliveryFails++;
      savePending(pendingWake, pendingBcast);
      if (deliveryFails >= 2) {
        const renewed = sameParkEpisode("empty-turn");   // #13949: retries inside the episode stay quiet
        retryAt = await parkSeat("empty-turn", pendingWake.length, 0, { assigners });
        if (!renewed) await notifyAssigners(assigners,
          `⛔ your contract is PARKED on ${SESSION} (empty-turn: two exit-0 turns with no worktree change, substantive output or bus activity)${parkLifts()} · asked: "${asked}"`);
        lastTurnAt = Date.now();
        return;
      }
      const wait = RETRY_MS[Math.min(deliveryFails - 1, RETRY_MS.length - 1)];
      retryAt = Date.now() + wait;
      log(`\x1b[33mturn was EMPTY — wake not consumed, ${pendingWake.length} message(s) stay owed; retrying in ${Math.round(wait / 1000)}s\x1b[0m`);
      await notifyAssigners(assigners,
        `🫥 EMPTY turn on ${SESSION} (exit 0, ${secs}s — no worktree change, no substantive output, no bus activity) · wake stays owed · retrying in ${Math.round(wait / 1000)}s · asked: "${asked}"`);
    } else {
      // #17851: on disk before the messages it answers are let go, so a kill in between loses neither.
      const checked = await seatChecks.turnEnded({ card: sessionCard, messages: wakeForTurn, assigners, asked, secs, base: statedBase });
      settle(); askAnswerId = 0;
      pendingBcast = []; deliveryFails = 0; retryAt = 0;
      await unpark("a turn landed", wakeForTurn);   // #7914: the seat is working again — the park record must not outlive it
      // #7778: reconcile BEFORE the write below so the persisted snapshot carries the seen-set.
      await reconcileSessionReads(cursor);
      savePending(pendingWake, pendingBcast);
      await reportHealthy();
      // #9778: the seat moves its own card mid-turn — a card that just reached testing/done
      // releases the containers recorded against it, one bus line naming them.
      if (sessionCard > 0) {
        try {
          const { task } = await api(`/card?project=${encodeURIComponent(PROJ)}&id=${sessionCard}`);
          if (cardOverForSeat(task, SESSION)) await janitorStop(`#${sessionCard} → ${task.status}`, sessionCard, { checksPending: checked });
          // #11855: a handoff was written and no wake is queued, so the card would idle; wake it
          // ourselves into the fresh session unless the seat already moved it to testing/done.
          else if (task && capArmed?.card === sessionCard && !pendingWake.length) {
            pendingWake.push({ id: `cap-${sessionCard}-${capHandoffs[sessionCard] || 0}`, from: SESSION, to: SESSION, card: sessionCard, kind: "status", ts: Date.now(),
              text: `#${sessionCard}: the context cap handoff note is written; continue the card in this fresh session.` });
            savePending(pendingWake, pendingBcast);
            log(`context cap: #${sessionCard} re-queued itself into a fresh session`);
          }
        } catch {}
      }
      if (!checked) await notifyAssigners(assigners, doneText({ session: SESSION, secs, asked }), 280, "", true);
    }
    // #11559: the pause is judged AFTER the classification so it never masks it — a failed turn
    // (ec !== 0) stays in its own ladder, and only a clean-exit turn hands its card to the stop.
    // The stop blocks FUTURE turns for THIS card only: a different card starts clean, and the
    // alert names the two ways out (move the card, or restart the seat, resetting the counter).
    lastTurnAt = Date.now();
  }
})().catch(endedBy);
