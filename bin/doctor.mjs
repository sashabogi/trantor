#!/usr/bin/env node
// trantor doctor — tell a fresh user exactly where they stand and what to do next.
// Checks: runtime, hub, plugin, each CLI (installed? wired? AUTHENTICATED?), API keys,
// quota profile, optional Scrooge brain. Prints a checklist with copy-paste fixes.
//   node bin/doctor.mjs
import { AGENT_CLIS, probeAgentCli } from "../lib/agent-cli-compatibility.mjs";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { homedir } from "node:os";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveProject, resolveProjectInfo, resolveHub, DEFAULT_HUB_URL, gitRoot, readProjectId, checkoutFor, localCheckoutFor, orchSessionsPath, PROJECT_MARKER, busDir as resolveBusDir } from "../lib/project.mjs";
import { loadOrCreate } from "../lib/identity.mjs";
import { sfetchJson } from "../lib/signed-fetch.mjs";
import { scan } from "../lib/splitbrain.mjs";
import { resolveSecrets, envFileSecrets, backendFor } from "../lib/secrets.mjs";
import { resolveStateFlags } from "../lib/state/flags.mjs";
import { probeClaudeIntegration, HERDR_CLAUDE_INSTALL } from "../lib/herdr-integration.mjs";
import { ensureHerdrSigned, HERDR_SIGN_IDENTIFIER, probeHerdrSigning } from "../lib/herdr-signing.mjs";
import { herdrBin } from "./herdr-agent.mjs";
import { axeDoctorStatus } from "../lib/sim/axe-status.mjs";
import { plistPinnedPaths, scriptPinnedPaths, launcherPathFindings } from "../lib/launch-node.mjs";
import { canaryDoctorRows, readLastRun, readEpisodes, readRecovered, CANARY_LABEL } from "../lib/canary/canary.mjs";
import { dutyRunnerPid } from "../lib/canary/probes.mjs";
import { diskTimerStatus } from "../lib/disk-schedule.mjs";
import { slotCount } from "../lib/heavy-gate.mjs";
import { relayDoctorRow, relayStatus } from "../lib/relay-service.mjs";
import { enrollDoctorRow } from "../lib/enroll-broker/doctor.mjs";

import { collectorDoctorRow } from "../lib/collector-health.mjs";
import { guardianStatus } from "../lib/guardian/service.mjs";
import { seatRetirementPolicy, seatRetirementDescription } from "../lib/seat-retirement.mjs";
import { heldMail, listSeatStates } from "../lib/seat-state.mjs";
import { readConfig } from "../lib/project.mjs";
import { rebootRestoreStatus, RESTORE_FIX } from "../lib/restore-status.mjs";
import { claudeContextWarnings } from "../lib/claude-context-window.mjs";
import { dutyEpisodeRows, dormantLine, goneQueues, goneSeatLine, liveProjects, orphanLine, pausedProjects, queueSeat, registeredSeats, runnerAlive, seatEnd, worktreeSeats } from "../lib/doctor-standing.mjs";
import { heartbeatService } from "../lib/machine-heartbeat.mjs";
import { machineLabel } from "../lib/machine-label.mjs";
import { fetchKimiSignedInMachines, KIMI_LOGIN_CMD, kimiSignedOutMessage, readKimiAuth } from "../lib/kimi-auth.mjs";

import { createDoctorReport, renderDoctorReport } from "../lib/doctor-report.mjs";
import { unreadAfterWake } from "../lib/doctor-wake.mjs";
import { wakeIdentity } from "../lib/setup-wake.mjs";
import { requireOwnerAccount } from "../lib/identity.mjs";
import { setupArgs, setupCli } from "../lib/setup-check/cli.mjs";
import { checkSetup, renderSetup } from "../lib/setup-check/index.mjs";
if (setupArgs(process.argv.slice(2))) {
  if (["--fix", "--allow", "--undo"].some(flag => process.argv.includes(flag))) {
    try { requireOwnerAccount(); } catch (error) {
      const result = { id: "setup", state: "failed", problem: { text: error.message, steps: [] } };
      console.log(process.argv.includes("--json") ? JSON.stringify(result) : error.message); process.exit(1);
    }
  }
  const result = await setupCli(process.argv.slice(2));
  console.log(result.output); process.exit(result.code);
}
try { requireOwnerAccount(); }
catch (error) { console.error(error.message); process.exit(1); }

const H = homedir();
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const has = (c) => { try { execSync(`command -v ${c}`, { stdio: "ignore", shell: "/bin/sh" }); return true; } catch { return false; } };
// Claude Code keeps its credentials in the macOS Keychain. Attribute-only lookup (no -w, no -g), so
// it never reads the secret and never raises an access prompt — a GUI prompt from a health check
// would be worse than the unknown it answers.
const keychainHas = (svc) => {
  if (process.platform !== "darwin") return false;
  try { execSync(`security find-generic-password -s ${JSON.stringify(svc)}`, { stdio: "ignore" }); return true; } catch { return false; }
};
const read = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
// --json makes the SAME engine feed the desktop app. Without it the app would have to re-implement
// detection (or parse this text), and the two would drift — the CLI would say a seat is wired while
// the app said otherwise, with no way to tell which was right.
const JSON_MODE = process.argv.includes("--json");
// --fix lets the doctor ACT on the one issue it can fix itself: re-signing herdr (#14579). Every
// other row stays read-only with its copy-paste fix, so the flag changes exactly one behaviour.
const FIX_MODE = process.argv.includes("--fix");
const { report: REPORT, section, ok, warn, note, optional, notSetUp } = createDoctorReport();

// runtime + hub + client version
section("core");
Number(process.versions.node.split(".")[0]) >= 18 ? ok(`node ${process.versions.node}`) : warn(`node ${process.versions.node} too old`, "install node >= 18");
const cfg = read(join(H, ".agent-bus", "config.json")) || {};
section("reboot restore");
try {
  const status = rebootRestoreStatus({ home: H, readText: path => {
    try { return readFileSync(path, "utf8"); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  } });
  note(status.summary);
  // Without herdr there is nothing to restore; its own row says how to get it.
  if (status.issue && !has("herdr")) notSetUp("herdr is not installed, so agents' windows are not reopened after a restart", "https://herdr.dev");
  else if (status.issue) warn(status.pathSummary, RESTORE_FIX);
  else note(status.pathSummary);
} catch (error) { warn(`reboot restore state unreadable: ${error.message}`); }
ok(`heavy gates: ${slotCount()} concurrent build/test slots (heavyGateSlots in machine config)`);
if (readConfig().healthHeartbeat === false) note("machine heartbeat disabled in config");
else if (["darwin", "linux"].includes(process.platform)) {
  try {
    const { state } = heartbeatService("status");
    if (state === "healthy") ok("machine heartbeat running with a recent successful beat");
    else (state === "no recent successful beat" ? warn : notSetUp)(`machine heartbeat ${state}`, state === "no recent successful beat"
      ? "Check the project hub pin and machine key enrollment, then run trantor machine heartbeat status"
      : "trantor machine heartbeat install");
  } catch (error) { warn(`machine heartbeat status unavailable — ${error.message}`, "trantor machine heartbeat status"); }
}
const guardian = guardianStatus({ bus: resolveBusDir(), sampleMs: cfg.resourceGuardian?.sampleMs });
if (guardian.ok) ok(guardian.message);
else optional(guardian.message, guardian.fix);
if (process.platform === "linux") {
  const system = process.getuid() === 0;
  if (diskTimerStatus(undefined, { system })) ok(`disk janitor: hourly systemd ${system ? "system" : "user"} timer active`);
  else optional(`disk janitor: hourly systemd ${system ? "system" : "user"} timer inactive`, system ? "trantor disk install" : "trantor disk install; loginctl enable-linger $(id -un)");
}
{
  const row = await enrollDoctorRow({ seatsCanRun: ["claude", "codex", "kimi", "opencode"].some(has) });
  if (row) row.level === "ok" ? ok(row.message) : warn(row.message, row.fix);
}
// The hub THIS directory's project actually routes to — pins first. Reading only the global
// default meant the doctor could report a healthy local hub while every session in the project
// was talking to remotehost, which is exactly the blindness the routing section below exists to end.
const PROJECT = resolveProject(process.cwd());
const HUB = resolveHub(PROJECT);
let hubUp = false;
try {
  const h = await (await fetch(`${HUB}/health`, { signal: AbortSignal.timeout(2000) })).json();
  hubUp = true;
  ok(`hub up at ${HUB} (${h.peers} peers known)`);
} catch {
  warn(`hub not reachable at ${HUB}`, `bash ${join(ROOT, "deploy", "setup.sh")}   # installs the always-on service`);
}

// version — heartbeat/presence support
const pkg = read(join(ROOT, "package.json"));
if (pkg?.version) {
  const min = [0, 17, 0];
  const cur = pkg.version.split(".").map(Number);
  const tooOld = cur[0] < min[0] || (cur[0] === min[0] && (cur[1] < min[1] || (cur[1] === min[1] && cur[2] < min[2])));
  tooOld ? warn(`trantor v${pkg.version} too old — heartbeat/presence requires v0.17.0+`, "npm update -g trantor") : ok(`trantor v${pkg.version}`);
} else warn("could not read trantor version", "reinstall: npm install -g trantor");

// ── project identity (#6724): a directory rename left every record under the old name and minted
// an empty twin. The id in .trantor/project.json survives a rename; this section says whether THIS
// checkout has one and names every orchestrated project whose checkout is gone, with the fix.
section("project identity");
{
  const root = gitRoot(process.cwd()) || process.cwd();
  const label = basename(root);
  const { via } = resolveProjectInfo(process.cwd());
  const marked = readProjectId(root);
  if (marked) ok(`${marked} recorded in ${PROJECT_MARKER}${marked !== label ? ` — directory "${label}" is a label; the identity survived a rename` : ""}`);
  else if (via === "env" || via === "worktree") note(`${PROJECT} named by ${via === "env" ? "RELAY_PROJECT" : "the seat worktree path"}; the checkout itself is unmarked`);
  else note(`${PROJECT} is named by its directory; a rename would orphan its pin, board and orchestrator row → trantor project ${PROJECT}   (records ${PROJECT_MARKER}; commit it)`);
  // An orphan is a name with an orchestrator row (a session ran HERE) and no checkout. A pin alone
  // is not evidence: projects that live on another machine are pinned here too, so pins get a note.
  const orchRows = (() => { try { return [...new Set(readFileSync(orchSessionsPath(), "utf8").split("\n").map(l => l.split("\t")[0]).filter(Boolean))]; } catch { return []; } })();
  const pinned = Object.keys(cfg.hubs || {});
  // #15475: an orphan is a standing fact, not a fresh alarm on every run — one quiet line names
  // them all with the command that reclaims each, and the line is gone once that command runs.
  const orphans = orchRows.filter(name => !localCheckoutFor(name));
  if (orphans.length) note(orphanLine(orphans, { pinned }));
  const pinnedOnly = pinned.filter(n => !orchRows.includes(n) && !localCheckoutFor(n));
  if (pinnedOnly.length) note(`${pinnedOnly.length} pinned project(s) with no checkout here (${pinnedOnly.slice(0, 8).join(", ")}${pinnedOnly.length > 8 ? ", …" : ""}) — fine when they live on another machine`);
  if (!orphans.length) ok("every orchestrated project still has its checkout");
}

// ── hub routing: is any project split across two hubs? ───────────────────────────────────────
// Cards, messages and collision detection only work over ONE hub. A project split across two
// breaks silently — every seat reports healthy and half the work records where nobody looks.
section("hub routing");
{
  const pin = (cfg.hubs || {})[PROJECT] || "";
  note(`${PROJECT} → ${HUB}${pin ? "  (pinned)" : process.env.RELAY_URL ? "  (RELAY_URL override)" : "  (unpinned — falls back to the default)"}`);
  const owner = String(cfg.ownerIdentity || "");
  // Unsigned, an enforce hub answers "signature required" and a full hub reads as deserted. Sign
  // as the owner when we have one, and say plainly when we cannot rather than guessing.
  const identity = owner ? (() => { try { return loadOrCreate(owner, "human"); } catch { return null; } })() : wakeIdentity();
  if (!identity) note("no owner identity in config — hubs are probed UNSIGNED, so an enforce hub will refuse the read");
  let scanned = null;
  try { scanned = await scan(cfg, identity, { defaultUrl: DEFAULT_HUB_URL, timeoutMs: 6000 }); }
  catch (e) { note(`split-brain check could not run (${e?.message || e})`); }
  if (scanned) {
    REPORT.splitbrain = { findings: scanned.findings, blind: scanned.blind, checked: scanned.checked };
    for (const b of scanned.blind) warn(`hub ${b.url} could not be read — ${b.reason}`, "detection is PARTIAL until this hub answers; a split hiding behind it will not be reported");
    for (const f of scanned.findings) f.severity === "warn" ? warn(f.message, f.fix) : warn(`SPLIT-BRAIN — ${f.message}`, f.fix);
    if (!scanned.findings.length && !scanned.blind.length) ok(`no split-brain — every live project sits on exactly one hub (${scanned.checked} hub${scanned.checked === 1 ? "" : "s"} cross-checked)`);
    else if (!scanned.findings.length) ok(`no split-brain among the ${scanned.checked} hub${scanned.checked === 1 ? "" : "s"} that answered`);
  }
}

section("phone relay");
{
  const status = await relayStatus({ config: cfg, project: PROJECT, hub: HUB });
  const row = relayDoctorRow(status);
  row.level === "ok" ? ok(row.message) : row.level === "note" ? note(row.message) : warn(row.message, row.fix);
}

// ── duty seat: is the fleet's watcher actually alive? ────────────────────────────────────────
// A dead watcher raises no error of its own, it just stops producing nudges (it once sat dead for
// four days while everything else reported green), so this row makes that state loud: process,
// keepalive, hub registration and the freshness of the seat's last hub beat, each with its fix.
section("duty seat (the fleet watcher)");
{
  const BUSD = join(H, ".agent-bus");
  const DUTY_PLIST = join(H, "Library", "LaunchAgents", "com.trantor.duty.plist");
  const FIX_UP = "trantor duty up   (installs the launchd keepalive com.trantor.duty, which relaunches the seat after a crash or reboot)";
  const pid = dutyRunnerPid({ busDir: BUSD,
    readText: path => { try { return readFileSync(path, "utf8"); } catch { return ""; } },
    pidAlive: pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } },
    exec: (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 * 1024 }),
  });
  // #14646: ALIVE is not AWAKE. The duty process once sat up for three days on a node binary a
  // Homebrew upgrade had deleted mid-flight — it lost the hub, parked, and took no turn while
  // looking healthy. The runner's turn log is on disk and survives the process: the one witness
  // that does not go down with the hub. A seat that is up must have turned within 24h.
  if (pid) {
    let lastTurn = 0, lastBoot = 0;
    try {
      for (const f of readdirSync(join(BUSD, "logs")).filter(n => n.endsWith("-trantor-duty.jsonl"))) {
        for (const line of readFileSync(join(BUSD, "logs", f), "utf8").split("\n")) {
          if (!line) continue;
          try {
            const row = JSON.parse(line);
            if (!Number.isFinite(row.ts)) continue;
            if (row.boot) lastBoot = Math.max(lastBoot, row.ts);
            if (Number.isInteger(row.turn) && row.turn > 0) lastTurn = Math.max(lastTurn, row.ts);
          } catch {}
        }
      }
    } catch {}
    const ago = (ms) => ms < 60e3 ? `${Math.max(1, Math.round(ms / 60e3))}m` : ms < 3600e3 ? `${Math.round(ms / 60e3)}m` : ms < 86400e3 ? `${Math.round(ms / 3600e3)}h` : `${Math.round(ms / 86400e3)}d`;
    const when = (ts) => `${new Date(ts).toISOString().slice(0, 16).replace("T", " ")} UTC`;
    if (lastTurn && Date.now() - lastTurn <= 24 * 3600e3) {
      ok(`duty seat: turned ${ago(Date.now() - lastTurn)} ago (${when(lastTurn)})`);
    } else if (!lastTurn && lastBoot && Date.now() - lastBoot < 10 * 60e3) {
      note(`duty seat: restarted ${ago(Date.now() - lastBoot)} ago — no turn yet (the kickoff lands within minutes)`);
    } else if (lastTurn) {
      warn(`duty seat: ALIVE but turnless — the process is up (pid ${pid}) yet its last turn was ${ago(Date.now() - lastTurn)} ago (${when(lastTurn)}); nothing has triaged the fleet since`,
        "trantor duty up   (a seat that is up but not turning is parked or hub-lost; a restart revives it)");
    } else {
      warn(`duty seat: process up (pid ${pid}) but NO turn on record — it has never woken`,
        "trantor duty up   (restart it; the kickoff turn should land within minutes)");
    }
  }
  const keepalive = existsSync(DUTY_PLIST);
  // The seat watches the FLEET hub — the most common project hub in config, the exact pick
  // bin/duty.mjs makes — not necessarily THIS project's hub.
  const counts = new Map();
  for (const u of Object.values(cfg.hubs || {})) counts.set(u, (counts.get(u) || 0) + 1);
  const fleet = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || cfg.url || "";
  const signed = cfg.ownerIdentity ? (() => { try { return loadOrCreate(cfg.ownerIdentity, "human"); } catch { return null; } })() : wakeIdentity();
  const hubGet = (path) => sfetchJson(`${fleet}${path}`, { method: "GET", identity: signed, signal: AbortSignal.timeout(4000) })
    .then((r) => (r?.ok ? r.json() : null)).catch(() => null);
  if (!fleet) {
    note("duty seat: no hub pinned — cannot check the fleet feed");
  } else {
    const st = await hubGet("/overseer/status");
    const peers = await hubGet("/peers");
    for (const peer of peers?.peers || []) {
      if (peer.online && peer.machine !== machineLabel(cfg) && /^parked \(exhausted\) ·/.test(peer.status || "")) {
        note(`${peer.session} on ${peer.machine || "remote machine"}: ${peer.status}`);
      }
    }
    const dutySession = st?.dutySession || "";
    if (!dutySession) for (const row of await unreadAfterWake(hubGet)) {
      warn(`${row.recipient}: message #${row.id} is still unread after the wake service had its chance`, "Check trantor wake-nudge status and the receiver's Claude socket");
    }
    const beat = dutySession ? (peers?.sessions || []).find((p) => p.session === dutySession)?.lastSeen || 0 : 0;
    const ageMin = beat ? Math.floor((Date.now() - beat) / 60000) : null;
    const age = ageMin == null ? "no beat yet" : ageMin < 1 ? "beat just now" : ageMin < 60 ? `last beat ${ageMin}m ago` : `last beat ${Math.floor(ageMin / 60)}h ago`;
    // #15475: an episode is a state with a duration. The hub dates it, drops it once its ids are
    // consumed, and a project the hub has forgotten takes its record along; here an episode is red
    // only while it is young and the project is one this machine can still reach. A project with no
    // live session and no checkout, or paused on purpose, is named once, quietly.
    const episodes = dutyEpisodeRows({
      failures: st?.dutyFailures, live: liveProjects(peers),
      hasCheckout: (project) => !!localCheckoutFor(project), paused: pausedProjects(cfg),
    });
    REPORT.dutyEpisodes = { live: episodes.live.length, dormant: episodes.dormant.map(d => d.project), expired: episodes.expired };
    for (const row of episodes.live.slice(0, 10)) warn(row.message, row.fix);
    if (episodes.dormant.length) note(dormantLine(episodes.dormant));
    if (!st || !peers) {
      // The core section already flags a dead hub; here we only refuse to guess.
      note(`duty seat: hub feed UNKNOWN — ${fleet} did not answer the duty read${cfg.ownerIdentity ? "" : " (no owner identity to sign with)"}`);
      pid ? ok(`duty seat: process running (pid ${pid})`) : optional("duty seat: not running and its hub feed cannot be checked", FIX_UP);
    } else if (pid && dutySession && ageMin != null && ageMin > 5) {
      warn(`duty seat: process up (pid ${pid}) but the hub heard nothing for ${Math.floor(ageMin / 60) >= 1 ? Math.floor(ageMin / 60) + "h " : ""}${ageMin % 60}m — it is running deaf`, "trantor duty down && trantor duty up");
    } else if (pid) {
      ok(`duty seat: running (pid ${pid}${dutySession ? `, ${dutySession} on the fleet hub` : ""}, ${age})`);
      if (process.platform === "darwin" && !keepalive) optional("duty seat: running WITHOUT a keepalive — a crash or reboot leaves it down", FIX_UP);
    } else if (dutySession) {
      warn(`duty seat: the hub still points at ${dutySession} but no seat process is running — escalations go into a hole`, FIX_UP);
    } else if (keepalive) {
      warn("duty seat: keepalive installed but the seat is down — launchd should have relaunched it", `launchctl list | grep com.trantor.duty   then: trantor duty down && trantor duty up`);
    } else {
      notSetUp("duty seat: optional model-backed triage is not enabled; idle-session wake runs separately", FIX_UP);
    }
  }
}

// ── launch agents: every com.trantor.* job must still have a program to run ───────────────────
// #14646: a Homebrew node upgrade deletes the versioned Cellar path older launchers pinned, and
// launchd restarts the job into exit 126 — the seat dies silently while everything else looks
// installed. Pinned paths must exist now, and a /Cellar/ path is wrong even while it survives.
section("idle-session wake");
if (process.platform !== "darwin") notSetUp("idle-session wake is currently macOS only");
else {
  const plist = join(H, "Library", "LaunchAgents", "com.trantor.wake-nudge.plist");
  if (!existsSync(plist) || !wakeIdentity()) warn("wake service or its identity is missing", "trantor setup");
  else {
    try { execFileSync("launchctl", ["print", `gui/${process.getuid()}/com.trantor.wake-nudge`], { timeout: 3000, stdio: "ignore" }); ok("idle-session wake service is loaded"); }
    catch { warn("idle-session wake service is not loaded", "trantor setup"); }
  }
}

section("launch agents (com.trantor.*)");
{
  const AGENTS_DIR = join(H, "Library", "LaunchAgents");
  const AGENT_FIX = {
    "com.trantor.duty": "trantor duty up   (rewrites the duty launcher to resolve node at exec time)",
    "com.trantor.relay": "trantor relay install   (rewrites the phone relay launcher to resolve node at exec time)",
    "com.trantor.wake-nudge": "trantor duty up   (reinstalls the wake-nudge keepalive)",
    "com.trantor.disk": "trantor disk install   (rewrites the hourly disk janitor job)",
    "com.trantor.canary": "trantor canary install   (rewrites the daily canary job)",
    "com.trantor.machine-heartbeat": "trantor machine heartbeat install",
    "com.trantor.balances": "trantor duty up   (reinstalls the balances collector)",
    "com.trantor.resource-guardian": "trantor duty up   (reinstalls the resource guardian)",
    "com.trantor.herdr": "trantor herdr install   (rewrites herdr's login agent and restore script)",
    "com.trantor.seats": "trantor seats login install   (rewrites the seat-restore login job)",
    "com.trantor.hub": "bash deploy/setup.sh   (reinstalls the hub service, which resolves node at exec time)",
  };
  const REPORT_FAULT = (name, finding, fix) => {
    const message = finding.kind === "cellar"
      ? `pins a versioned Homebrew Cellar path — ${finding.path} (the next brew upgrade deletes it; launchd restarts the job into exit 126)`
      : finding.kind === "worktree"
      ? `pins a seat worktree path — ${finding.path} (the seat that wrote it was pruned; point it back at the installed CLI)`
      : `program path does not exist — ${finding.path} (a Homebrew node upgrade deletes versioned paths)`;
    warn(`${name}: ${message}`, fix);
  };
  // #15136: a collector that cannot publish wrote its marker and nothing read it for two days.
  const collector = collectorDoctorRow({ bus: resolveBusDir() });
  if (collector) warn(collector.message, collector.fix);
  let agents = 0, faults = 0;
  if (!existsSync(AGENTS_DIR)) {
    note("launch agents: no ~/Library/LaunchAgents on this machine (launchd is macOS-only) — nothing to check");
  } else {
    for (const f of readdirSync(AGENTS_DIR).filter(n => /^com\.trantor\..+\.plist$/.test(n)).sort()) {
      const label = f.replace(/\.plist$/, "");
      const fix = AGENT_FIX[label] || `re-run the command that installed ${label}`;
      let text = "";
      try { text = readFileSync(join(AGENTS_DIR, f), "utf8"); } catch { continue; }
      agents++;
      if (label === "com.trantor.disk" && /<key>(Hour|Weekday)<\/key>/.test(text)) {
        warn("disk janitor still uses the old daily or weekly schedule", fix);
        faults++;
      }
      for (const finding of launcherPathFindings(plistPinnedPaths(text))) { REPORT_FAULT(label, finding, fix); faults++; }
    }
    if (!agents) note("launch agents: no com.trantor.* jobs installed in ~/Library/LaunchAgents (the duty keepalive, disk janitor and hub service each add one)");
  }
  // A plist only proves its launcher exists; the launcher must prove its own programs do (#15497:
  // <bus>/launchers/trantor-*, plus the legacy scripts older plists still exec). Checked even
  // without LaunchAgents: a --window duty seat has a launcher but no plist.
  const launchersDir = join(resolveBusDir(), "launchers");
  let launcherNames = [];
  try { launcherNames = readdirSync(launchersDir).filter((n) => /^trantor-/.test(n)).sort(); } catch { /* not installed yet */ }
  const scripts = [
    // trantor-<service> maps to the com.trantor.<service> fix line
    ...launcherNames.map((n) => [`launcher (${n})`, join(launchersDir, n), AGENT_FIX[`com.trantor.${n.replace(/^trantor-/, "")}`] || `re-run the command that installed ${n}`]),
    ["duty launcher (duty-launch.sh)", join(H, ".agent-bus", "duty-launch.sh"), AGENT_FIX["com.trantor.duty"]],
    ["phone relay launcher (relay-launch.sh)", join(H, ".agent-bus", "relay-launch.sh"), AGENT_FIX["com.trantor.relay"]],
    ["herdr restore script (trantor-herdr-restore.sh)", join(AGENTS_DIR, "trantor-herdr-restore.sh"), AGENT_FIX["com.trantor.herdr"]],
  ];
  for (const [name, path, fix] of scripts) {
    if (!existsSync(path)) continue;
    let text = "";
    try { text = readFileSync(path, "utf8"); } catch { continue; }
    for (const finding of launcherPathFindings(scriptPinnedPaths(text))) { REPORT_FAULT(name, finding, fix); faults++; }
  }
  if (agents && !faults) ok(`every com.trantor.* launch agent's program path exists (${agents} agent${agents === 1 ? "" : "s"})`);
}

// #14655: the feature canary's last run, so a feature that went dark shows up here too.
section("feature canary");
{
  const canaryBus = resolveBusDir();
  for (const row of canaryDoctorRows({ lastRun: readLastRun(canaryBus), episodes: readEpisodes(canaryBus), recovered: readRecovered(canaryBus), installed: existsSync(join(H, "Library", "LaunchAgents", `${CANARY_LABEL}.plist`)) })) {
    row.level === "ok" ? ok(row.message) : row.level === "note" ? note(row.message) : optional(row.message, row.fix);
  }
}

// One line per installed binary, including provider seats sharing opencode.
section("agent CLI versions");
for (const spec of AGENT_CLIS) {
  if (!has(spec.cli)) continue;
  const row = probeAgentCli(spec);
  if (row.state === "below_minimum") warn(row.message, spec.update_command);
  else if (row.state === "ok") ok(row.message);
  else note(row.message);
}

// claude plugin
section("claude (the orchestrator)");
for (const message of claudeContextWarnings(cfg)) {
  warn(message, "Align contextWindow with Claude Code's autoCompactWindow, or use /autocompact 1M to keep the full window.");
}
if (!has("claude")) notSetUp("claude CLI not found", "install Claude Code: https://claude.com/claude-code");
else {
  const st = read(join(H, ".claude", "settings.json")) || {};
  Object.keys(st.enabledPlugins || {}).some(k => k.startsWith("agent-bus@") || k.startsWith("trantor@"))
    ? ok("plugin installed")
    : warn("plugin not installed", "claude plugin marketplace add sashabogi/trantor && claude plugin install trantor");
}

// herdr's own claude integration reports the session id at SessionStart; without it the desktop app
// cannot tell which session a pane is running. Read-only probe, and an odd answer is "unknown".
// The signing row below answers the OTHER herdr question: is the binary's code identity stable.
section("herdr");
{
  const h = probeClaudeIntegration();
  if (h.state === "absent") note("herdr: skipped (not installed)");
  else if (h.state === "installed") ok(`herdr claude integration installed (${h.detail})`);
  else if (h.state === "unknown") note(`herdr claude integration: unknown (${h.detail})`);
  else warn(h.state === "outdated" ? `herdr claude integration is outdated (${h.detail})` : "herdr claude integration is not installed", HERDR_CLAUDE_INSTALL);
  // #14579: Screen Recording follows the binary's code identity, and herdr's stock ad-hoc
  // signature changes on every update — silently orphaning the TCC grant. Report-only unless
  // --fix: the re-sign is the same idempotent ensureHerdrSigned the install path runs.
  const s = probeHerdrSigning(herdrBin());
  if (s.state === "developer-id") ok(`herdr is Developer-ID signed (${s.detail})`);
  else if (s.state === "skipped") note("herdr signing: skipped (not macOS)");
  else if (s.state === "unknown") note(`herdr signing: unknown (${s.detail})`);
  else if (s.state === "absent") { /* the integration rows above already said herdr is absent */ }
  else if (FIX_MODE) {
    const fixed = ensureHerdrSigned(herdrBin());
    if (fixed.outcome === "resigned") ok(`herdr re-signed as ${HERDR_SIGN_IDENTIFIER} with ${fixed.identity} — Screen Recording survives herdr updates`);
    else if (fixed.outcome === "already") ok(`herdr is already signed as ${HERDR_SIGN_IDENTIFIER}`);
    else if (fixed.outcome === "failed") warn(`herdr re-sign failed — ${fixed.reason}`, "trantor herdr install   (re-runs the same re-sign)");
    else warn(`herdr is ${s.state === "adhoc" ? `ad-hoc signed (${s.detail})` : "not Developer-ID signed"} — Screen Recording breaks on every herdr update while the toggle still shows ON`, "trantor herdr install   (re-signs herdr with your Developer ID under com.trantor.herdr)");
  }
  else {
    warn(`herdr is ${s.state === "adhoc" ? `ad-hoc signed (${s.detail})` : "not Developer-ID signed"} — Screen Recording breaks on every herdr update while the toggle still shows ON`,
      "trantor doctor --fix   (re-signs herdr with your Developer ID under com.trantor.herdr; or: trantor herdr install)");
  }
}

// crew CLIs: installed / wired / authenticated
section("crew CLIs (install any subset — seats follow the work)");
const kimiAuth = readKimiAuth(H);
const kimiMachines = has("kimi") && !kimiAuth.signedIn
  ? await fetchKimiSignedInMachines({ hub: hubUp ? HUB : "", home: H, env: process.env, project: PROJECT })
  : undefined;
const configuredProviders = new Set();
const CLIS = [
  // Claude is a SEAT, not only the orchestrator — crew-runner.mjs has a `claude` entry and the fleet
  // duty agent runs on it. It was checked only under "claude (the orchestrator)", which the Agents
  // view filters out, so the one harness that is always present had no card. Wired = the plugin,
  // since that is what carries the relay MCP server into the session.
  { name: "claude", bin: "claude",
    wired: () => Object.keys((read(join(H, ".claude", "settings.json")) || {}).enabledPlugins || {}).some(k => k.startsWith("agent-bus@") || k.startsWith("trantor@")),
    auth: () => !!process.env.ANTHROPIC_API_KEY || existsSync(join(H, ".claude", ".credentials.json")) || keychainHas("Claude Code-credentials"),
    login: "claude   (sign in with your Anthropic account on first run)" },
  { name: "codex",  bin: "codex",  wired: () => (readFileSync(join(H, ".codex", "config.toml"), "utf8")).includes("[mcp_servers.relay]"), auth: () => existsSync(join(H, ".codex", "auth.json")), login: "codex   (sign in with your ChatGPT account on first run)" },
  // Gemini CLI was retired for free/Pro/Ultra (Google → Antigravity `agy`). Kept as an
  // optional seat for enterprise/paid-key holders; for everyone else the seat moved to GLM/opencode,
  // and Gemini lives on only as a Scrooge cheap-model via GEMINI_API_KEY (the API/models aren't retired).
  { name: "gemini (CLI retired 2026-06-18)", bin: "gemini",   wired: () => !!read(join(H, ".gemini", "settings.json"))?.mcpServers?.relay, auth: () => existsSync(join(H, ".gemini", "oauth_creds.json")) || !!process.env.GEMINI_API_KEY || !!process.env.GOOGLE_API_KEY, login: "Gemini CLI retired 2026-06-18 (free/Pro/Ultra). Crew seat → GLM (opencode) or Antigravity `agy`. Gemini still serves as a Scrooge cheap-model via GEMINI_API_KEY." },
  { name: "kimi",   bin: "kimi",
    wired: () => !!read(join(H, ".kimi-code", "mcp.json"))?.mcpServers?.relay || !!read(join(H, ".kimi", "mcp.json"))?.mcpServers?.relay,
    auth: () => kimiAuth.signedIn,
    authedMsg: `kimi: signed in (${kimiAuth.artifact})`,
    unauthedMsg: () => `kimi: ${kimiSignedOutMessage({ machines: kimiMachines || [] })}`,
    login: KIMI_LOGIN_CMD },
  { name: "deepseek (via opencode)", bin: "opencode", wired: () => !!read(join(H, ".config", "opencode", "opencode.json"))?.mcp?.relay, auth: () => !!process.env.DEEPSEEK_API_KEY || (existsSync(join(H, ".agent-bus", ".env")) && readFileSync(join(H, ".agent-bus", ".env"), "utf8").includes("DEEPSEEK_API_KEY")) || !!read(join(H, ".local", "share", "opencode", "auth.json")), login: `get a key at platform.deepseek.com, then: echo 'DEEPSEEK_API_KEY=sk-…' >> ~/.agent-bus/.env` },
  { name: "glm (via opencode · coding plan)", bin: "opencode", wired: () => !!read(join(H, ".config", "opencode", "opencode.json"))?.mcp?.relay, auth: () => !!read(join(H, ".config", "opencode", "opencode.json"))?.provider?.["zai-coding-plan"]?.options?.apiKey, login: `put your Z.ai coding-plan key at ~/.config/opencode/opencode.json → provider["zai-coding-plan"].options.apiKey, then seat: trantor up glm:zai-coding-plan/glm-5.1` },
  // DeepSeek Harness — the open-source harness (everything-is-a-plugin). Wired = the trantor
  // profile exists (built by `trantor connect`: their CC-hooks bridge running OUR hooks + their MCP
  // client running our relay). API-billed via DEEPSEEK_API_KEY, same key the opencode deepseek seat uses.
  { name: "dsh (DeepSeek Harness)", bin: "dsh",
    wired: () => existsSync(join(H, ".dsh", "profiles", "trantor", "cordis.patch.yml")),
    auth: () => !!process.env.DEEPSEEK_API_KEY || [join(H, ".token-scrooge", ".env"), join(H, ".agent-bus", ".env")].some(f => { try { return readFileSync(f, "utf8").includes("DEEPSEEK_API_KEY"); } catch { return false; } }),
    login: "npm i -g @deepseek-ai/dsh && trantor connect   (uses DEEPSEEK_API_KEY). Seat: trantor up dsh" },
  // OpenRouter — the BYOM on-ramp: ONE key fronts hundreds of models. Rides opencode; the same
  // OPENROUTER_API_KEY Scrooge already uses authenticates the crew seat (the runner sources the
  // .env files). Available the moment the key exists in env/opencode + declared `openrouter=api`.
  { name: "openrouter (via opencode · BYOM, hundreds of models)", bin: "opencode", wired: () => !!read(join(H, ".config", "opencode", "opencode.json"))?.mcp?.relay, auth: () => !!process.env.OPENROUTER_API_KEY || !!read(join(H, ".config", "opencode", "opencode.json"))?.provider?.openrouter?.options?.apiKey || [join(H, ".token-scrooge", ".env"), join(H, ".agent-bus", ".env")].some(f => { try { return readFileSync(f, "utf8").includes("OPENROUTER_API_KEY"); } catch { return false; } }), login: `get a key at openrouter.ai/keys, then: echo 'OPENROUTER_API_KEY=sk-or-…' >> ~/.agent-bus/.env && trantor profile set openrouter=api && scrooge-capabilities (scores the catalog so the crew routes it by difficulty). Seat: trantor up openrouter (live-selects) or pin trantor up openrouter:openrouter/<vendor>/<model>` },
];
let installed = 0;
for (const c of CLIS) {
  if (!has(c.bin)) { note(`${c.name}: not installed (optional)`); continue; }
  installed++;
  let wired = false; try { wired = c.wired(); } catch {}
  if (wired) configuredProviders.add(c.bin);
  wired ? ok(`${c.name}: wired to the bus`) : warn(`${c.name}: installed but not wired`, `node ${join(ROOT, "bin", "connect.mjs")}`);
  let authed = false; try { authed = c.auth(); } catch {}
  authed
    ? ok(c.authedMsg || `${c.name}: authenticated`)
    : warn(c.unauthedMsg ? c.unauthedMsg() : `${c.name}: NOT authenticated — it will join the bus but fail on its first turn`, c.login);
}
if (!installed) notSetUp("no crew CLIs found", "install at least one of: codex, gemini, kimi, opencode — Trantor orchestrates whatever you have");

// ── providers: READY, not merely installed (#6390) ──────────────────────────────────────────
// The crew-CLI rows above say installed/wired. lib/providers.mjs says READY: one live usage call
// per provider (the SAME probes lib/balances.mjs serves the bar — no second detector), each
// answering with a state + reason, so "authenticated" never quietly means "expired" or "dry".
section("providers");
{
  const { providerStatus } = await import("../lib/providers.mjs");
  const statusOpts = {};
  if (kimiMachines) statusOpts.kimiMachines = kimiMachines;
  if (hubUp) statusOpts.hub = HUB;
  let rows = [];
  try { rows = await providerStatus(statusOpts); }
  catch (e) { note(`provider registry could not run (${e?.message || e})`); }
  for (const r of rows) {
    const line = `${r.provider}: ${r.state} — ${r.reason}`;
    if (r.state === "connected") ok(line);
    else if (!r.auth?.present && !configuredProviders.has(r.provider) && ["not_installed", "not_logged_in"].includes(r.state)) notSetUp(line);
    else if (r.state === "unknown") note(line);
    else warn(line, r.actions.includes("paste-key") ? `probe the key first: trantor provider verify ${r.provider} --key sk-…` : null);
  }
}

// ---- key attribution: WHICH key does each surface actually spend on? ------------------------
// A layered lookup with nothing showing which layer won once let Scrooge's key authenticate every
// crew seat (a $14 day the bill could not attribute). Precedence, highest first, mirroring the
// runner: the secret store (keychain, #6393), ~/.agent-bus/.env, ~/.token-scrooge/.env, process env.
section("provider keys (who spends on what)");
const KEY_VARS = ["DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "MOONSHOT_API_KEY", "ZAI_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "XAI_API_KEY", "INCEPTION_API_KEY"];
// Only some of these are a CREW credential: glm reads opencode.json, kimi its own credentials,
// codex its own login, so a shared value in their env var costs nothing and flagging it is noise.
// deepseek and openrouter DO take the env layer, and only when opencode.json gave them no literal
// key. The first version flagged all seven, five were false positives; a doctor gets skipped that way.
const OPENCODE_CFG = read(join(H, ".config", "opencode", "opencode.json")) || {};
const SEAT_ENV_VARS = { DEEPSEEK_API_KEY: "deepseek", OPENROUTER_API_KEY: "openrouter" };
const ENV_TEMPLATE = /\{env:([A-Z0-9_]+)\}/;
// Every var any opencode provider resolves from the environment, read out of opencode's own config.
const opencodeEnvVars = new Set();
for (const cfg of Object.values(OPENCODE_CFG?.provider || {})) {
  const m = ENV_TEMPLATE.exec(String(cfg?.options?.apiKey || ""));
  if (m) opencodeEnvVars.add(m[1]);
}
const crewUsesVar = (v) => {
  if (opencodeEnvVars.has(v)) return true;      // a seat resolves this var at run time — stated by the config itself
  const provider = SEAT_ENV_VARS[v];
  if (!provider) return false;
  const configured = OPENCODE_CFG?.provider?.[provider]?.options?.apiKey;
  // SAFETY: configured is the opencode.json apiKey field decoded by JSON.parse; the check
  // separates "a {env:VAR} template string" from any other shape (literal key / absent).
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  if (typeof configured === "string" && configured.includes("{env:")) return true;   // resolves from env at run time
  return !configured;                                                                 // a LITERAL key bypasses the env layer
};
const CREW_ENV = join(H, ".agent-bus", ".env");
const SCROOGE_ENV = join(H, ".token-scrooge", ".env");
const readEnvFile = (f) => {
  const out = {};
  try {
    for (const line of readFileSync(f, "utf8").split("\n")) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/);
      if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
    }
  } catch {}
  return out;
};
// Never print a key. The suffix is enough to match a line item in a provider console.
const mask = (v) => (!v ? "" : v.length <= 12 ? "****" : `${v.slice(0, 5)}…${v.slice(-4)}`);
const crewEnv = readEnvFile(CREW_ENV), scroogeEnv = readEnvFile(SCROOGE_ENV);
const storeEnv = resolveSecrets();
let anyKey = false, shared = 0; const sharedVars = [];
for (const v of [...new Set([...KEY_VARS, ...Object.keys(storeEnv)])]) {
  // The layer that answers is named on the line, in the runner's precedence.
  const answered = storeEnv[v] ? ["keychain", storeEnv[v]] : crewEnv[v] ? ["~/.agent-bus/.env (crew)", crewEnv[v]]
    : scroogeEnv[v] ? ["~/.token-scrooge/.env (FALLBACK)", scroogeEnv[v]] : process.env[v] ? ["process env", process.env[v]] : null;
  if (!answered) continue;
  anyKey = true;
  const [crewSrc, crewKey] = answered;
  const scroogeFileKey = scroogeEnv[v] || "";
  if (!crewUsesVar(v)) {
    ok(`${v}: Scrooge only ${mask(scroogeFileKey || crewKey)} — no crew seat reads this var`);
  } else if (crewKey && scroogeFileKey && crewKey === scroogeFileKey) {
    shared++; sharedVars.push(v);
    note(`${v}: crew + Scrooge share ONE key ${mask(crewKey)} — spend is indistinguishable on the bill`);
  } else {
    ok(`${v}: crew ${mask(crewKey)} via ${crewSrc}${scroogeFileKey && scroogeFileKey !== crewKey ? ` · scrooge ${mask(scroogeFileKey)} via ~/.token-scrooge/.env` : ""}`);
  }
}
if (!anyKey) note("no provider API keys found in the keychain, env, ~/.agent-bus/.env or ~/.token-scrooge/.env");
else if (!shared) ok("crew and Scrooge spend on separate keys — each shows up as its own line item");
else {
  warn(`${shared} provider key(s) do double duty (${sharedVars.join(", ")}) — a spike on the bill cannot be attributed to the crew or to Scrooge`,
    `mint a second key per provider and give the CREW its own, e.g.: printf '%s' '<new-crew-key>' | trantor secrets set DEEPSEEK_API_KEY   (Scrooge keeps ~/.token-scrooge/.env; the store wins over every file)`);
}
// Keys still living in the file (#6393): a mode-600 file is still a file any process of yours can
// read; the store is the keychain. Named by key so the fix is one command.
const straggling = envFileSecrets();
const storeNames = Object.keys(storeEnv);
if (straggling.live.length && backendFor(process.env, { create: true }) !== "none") {
  warn(`${straggling.live.length} key(s) still live in ~/.agent-bus/.env (${straggling.live.join(", ")})`,
    "trantor secrets migrate   (each moves to the keychain; the line becomes a `# NAME -> keychain` stub)");
} else if (straggling.live.length) {
  note(`${straggling.live.length} key(s) live in ~/.agent-bus/.env (${straggling.live.join(", ")}) — no keychain on this platform; TRANTOR_SECRETS_BACKEND=file opts into a file store`);
} else if (storeNames.length) {
  ok(`secret store: ${storeNames.length} key(s) in the ${backendFor()} (${storeNames.join(", ")}), none left in .env`);
}

// ── Trantor State flags (#7159): the runners resolve these through ONE place — process env first,
// ~/.agent-bus/.env second — and each line names the layer that answered, so a flag that LOOKED
// applied can no longer pass for armed.
section("trantor state flags");
{
  const resolved = resolveStateFlags();
  const setFlags = Object.entries(resolved).filter(([, r]) => r.layer !== "unset");
  for (const [name, r] of setFlags) ok(`${name}=${r.value} via ${r.layer}`);
  if (!setFlags.length) note("no state flags set — Trantor State runs dark by default (TDD §11)");
}

// brain
section("the brain");
has("scrooge") || existsSync(join(H, ".local", "bin", "scrooge"))
  ? ok("economics engine installed (routing + cost ledger active)")
  : optional("economics engine missing — Advisor runs without live pricing; relay_scrooge dormant", "trantor setup   (installs it automatically)");
const prof = read(join(H, ".agent-bus", "profile.json"));
prof?.providers && Object.keys(prof.providers).length
  ? ok(`quota profile set (${Object.entries(prof.providers).map(([k, v]) => `${k}=${v.plan}`).join(", ")})`)
  : notSetUp("quota profile not set — the Advisor will assume API billing everywhere", `node ${join(ROOT, "bin", "profile.mjs")} set claude=max codex=plus deepseek=api …  (use YOUR real plans)`);

// fleet — is the crew actually OPERATING, not just installed? Doctor once reported nine key and
// billing issues while the duty seat had held 48 undelivered messages for 22 hours and finished
// crew work went unread overnight: credentials EXIST is not the fleet is MOVING. Both signals are
// already on disk, written by the runner itself.
section("iOS simulator driver");
{
  const present = has("axe");
  let version = "";
  if (present) {
    try { version = execSync("axe --version", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
    catch { version = ""; }
  }
  const status = axeDoctorStatus(process.platform, present, version);
  if (status.kind === "ok") ok(status.message);
  else if (status.kind === "warn") optional(status.message, `bash ${join(ROOT, "bin", "install-axe.sh")}`);
  else note(status.message);
}

section("the fleet (is it actually running?)");
note(seatRetirementDescription(seatRetirementPolicy(readConfig(), resolveProject())));
{
  const busDir = join(H, ".agent-bus");
  // #15770: the seats the hubs still list for this machine, read as the owner when there is one,
  // once per hub this machine routes to — and only when a stuck-looking queue has no worktree here.
  const seatRosters = async () => {
    const signedOwner = (() => { try { return cfg.ownerIdentity ? loadOrCreate(cfg.ownerIdentity, "human") : null; } catch { return null; } })();
    const machineId = (() => { try { return readFileSync(join(busDir, "machine-id"), "utf8").trim(); } catch { return ""; } })();
    const hubs = [...new Set([process.env.RELAY_URL, ...Object.values(cfg.hubs || {}), cfg.url || DEFAULT_HUB_URL].filter(Boolean).map(String))];
    const rosters = await Promise.all(hubs.map(hub => sfetchJson(`${hub}/peers`, { method: "GET", identity: signedOwner, signal: AbortSignal.timeout(4000) })
      .then((r) => (r?.ok ? r.json() : null)).catch(() => null)));
    return registeredSeats(rosters, { machine: machineLabel(cfg) || process.env.RELAY_HOST_ID || machineId });
  };
  // #15770: what a seat says about itself, on disk: `stopped` in its ledger or a retirement record
  // make its queue leftover mail even where a worktree or a hub row survived, as a retired seat's
  // worktree does. The process table has the last word — a seat whose runner is up is live.
  const recordDir = process.env.AGENT_BUS_DIR || process.env.RELAY_DATA_DIR || busDir;
  const readText = (path) => { try { return readFileSync(path, "utf8"); } catch { return ""; } };
  let processTable;
  const commands = () => {
    if (processTable === undefined) {
      const snapshot = spawnSync("ps", ["-axo", "command="], { encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 * 1024 });
      processTable = snapshot.status === 0 && snapshot.stdout ? String(snapshot.stdout).split("\n") : null;
    }
    return processTable;
  };
  const endedSeats = (queues) => {
    const table = queues.some(q => q.band === "stuck") ? commands() : null;
    return queues.map(q => {
      if (q.band !== "stuck") return q;
      const { persona, project } = queueSeat(q.seat, q.snapshot);
      if (!persona || !project) return { ...q, end: "", alive: null };
      const ledger = readText(join(busDir, "logs", `${persona}-${project}.jsonl`));
      const retired = read(join(recordDir, `retired-${persona}-${project}.json`));
      const record = read(join(busDir, "seats", `${project}-${persona}.runner.json`));
      return { ...q, end: seatEnd({ ledger, retired }).end, alive: table ? runnerAlive(table, { persona, label: record?.label }) : null };
    });
  };
  // 1. Undelivered queues. A seat's record keeps what it still owes, so an old head means mail is
  //    stuck for that seat — whatever its process table says.
  let stuck = 0, seatStates = [];
  const abandonedSeats = [];
  const goneSeats = [];
  try {
    // Every queue is read before a line prints: whether a seat is gone needs the hub rosters, and
    // that read must not move a line's place in the report.
    seatStates = listSeatStates(busDir);
    const found = [];
    for (const { seat, files, state } of seatStates) {
      const { held, oldest } = heldMail(state);
      if (!held) continue;
      const hours = (Date.now() - oldest) / 3.6e6;
      // Three bands, because one flat warning per stuck queue is its own failure: leftovers from
      // projects that ended weeks ago would drown the one that matters. Under an hour is the retry
      // ladder doing its job; over a week is an abandoned seat, worth tidying, not alarming about;
      // the band between is the live stall.
      const abandoned = hours >= 24 * 7;
      found.push({ seat, files, held, hours, snapshot: state, band: !abandoned && hours >= 1 ? "stuck" : abandoned ? "abandoned" : "queued" });
    }
    const queues = endedSeats(found);
    // A stuck-looking queue whose seat is gone — stopped or retired, or no worktree here and no hub
    // row from this machine — is leftover mail, not a live stall: one quiet line with the count
    // and how to clear it.
    const homed = worktreeSeats(join(busDir, "worktrees"));
    const homeless = homed ? queues.filter(q => q.band === "stuck" && !homed.has(q.seat)) : [];
    const registered = homeless.length ? await seatRosters() : null;
    const gone = new Set(goneQueues(queues.filter(q => q.band === "stuck"), { homed, registered }).map(q => q.seat));
    for (const q of queues) {
      if (gone.has(q.seat)) goneSeats.push(q);
      else if (q.band === "stuck") {
        stuck++;
        warn(`${q.seat}: ${q.held} message(s) undelivered, oldest ${q.hours.toFixed(1)}h old — mail is not moving`,
          `the runner parks on quota/api failure and only a restart un-parks it: trantor up ${q.seat.split("-")[0]}   (duty: trantor duty up)`);
      } else if (q.band === "abandoned") abandonedSeats.push(`${q.seat} (${(q.hours / 24).toFixed(0)}d)`);
      else note(`${q.seat}: ${q.held} queued, oldest ${q.hours.toFixed(1)}h — within the retry ladder`);
    }
    if (abandonedSeats.length) {
      note(`${abandonedSeats.length} abandoned queue(s) older than a week: ${abandonedSeats.join(", ")} — leftovers from finished work, safe to delete`);
    }
    if (goneSeats.length) note(goneSeatLine(goneSeats, busDir));
    if (!stuck) ok("no live seat is sitting on undelivered mail");
  } catch { note(`no bus directory at ${busDir} yet — nothing has run`); }

  for (const { state } of seatStates) {
    if (state.park?.reason === "exhausted" && state.park.continuation?.summary) note(state.park.continuation.summary);
  }
  // 2. Park alerts. notifyOperator appends one line per park, so a park that happened while nobody
  //    was at the machine is still visible here afterwards — the point of writing it to disk.
  try {
    const alerts = readFileSync(join(busDir, "alerts.jsonl"), "utf8").trim().split("\n").filter(Boolean);
    const recent = alerts.map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(a => a && Date.now() - a.ts < 24 * 3.6e6);
    if (recent.length) {
      const last = recent[recent.length - 1];
      warn(`${recent.length} seat park alert(s) in the last 24h — most recent: ${last.title}`,
        `read them: tail ~/.agent-bus/alerts.jsonl   — then restart the seat named above`);
    } else ok("no seat has parked in the last 24h");
  } catch { ok("no seat has parked in the last 24h"); }
}

const issues = REPORT.issues.length;
const setup = await checkSetup();
if (JSON_MODE) console.log(JSON.stringify({ ...REPORT, setup, issueCount: issues }));
else {
  console.log(renderSetup(setup));
  console.log("\n" + renderDoctorReport(REPORT));
}
process.exit(issues ? 1 : 0);
