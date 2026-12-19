import { rebootRestoreStatus, RESTORE_FIX } from "../restore-status.mjs";
// #14655: one read-only probe per lib/canary/registry-data.json row. Every probe reads through the injected ctx
// (files, exec, fetch, the app socket) so tests drive each verdict, and none of them writes or sends.
import { join } from "node:path";
import { plistPinnedPaths, launcherPathFindings } from "../launch-node.mjs";

const pass = (detail) => ({ status: "pass", detail });
const fail = (detail) => ({ status: "fail", detail });
const skip = (detail) => ({ status: "skip", detail });

const DAY_MS = 24 * 3600e3;
const WAKE_NUDGE_FRESH_MS = 10 * 60e3;
const ago = (ms) => ms < 3600e3 ? `${Math.max(1, Math.round(ms / 60e3))}m` : ms < DAY_MS ? `${Math.round(ms / 3600e3)}h` : `${Math.round(ms / DAY_MS)}d`;

function lastDutyTurn(ctx) {
  const logs = join(ctx.busDir, "logs");
  let last = 0;
  for (const name of ctx.listDir(logs).filter((n) => n.endsWith("-trantor-duty.jsonl"))) {
    for (const line of (ctx.readText(join(logs, name)) || "").split("\n")) {
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        if (Number.isFinite(row.ts) && Number.isInteger(row.turn) && row.turn > 0) last = Math.max(last, row.ts);
      } catch {}
    }
  }
  return last;
}

async function hubHealth(ctx) {
  if (!ctx.hub) return null;
  try { return await ctx.fetchJson(`${ctx.hub}/health`); } catch { return null; }
}

export function dutyRunnerPid(ctx) {
  const directory = join(ctx.busDir, "trantor-duty");
  // Crew starts do not write duty.pid. Match the runner's directory, not a guardian or another seat.
  try {
    for (const line of ctx.exec("ps", ["-axo", "pid=,command="]).split("\n")) {
      const row = /^\s*(\d+)\s+(?:\S*\/)?node\s+(?:\S*\/)?crew-runner\.mjs\s+\S+\s+(.+?)\s*$/.exec(line);
      if (!row || (row[2] !== directory && !row[2].startsWith(directory + " --"))) continue;
      const pid = Number(row[1]);
      if (Number.isSafeInteger(pid) && pid > 0 && ctx.pidAlive(pid)) return pid;
    }
  } catch {}
  const pid = Number(ctx.readText(join(ctx.busDir, "duty.pid")) || "");
  return Number.isSafeInteger(pid) && pid > 0 && ctx.pidAlive(pid) ? pid : 0;
}

export async function dutyTurns(ctx) {
  const pid = dutyRunnerPid(ctx);
  if (!pid) return fail("the duty seat is not running (no live crew runner or duty.pid); bring it back with trantor duty up");
  const health = await hubHealth(ctx);
  if (health?.duty && health.duty.online === false) return fail(`the duty process is up (pid ${pid}) but the hub reports it offline`);
  const last = lastDutyTurn(ctx);
  if (!last) return fail(`the duty process is up (pid ${pid}) but has no turn on record`);
  const age = ctx.now - last;
  if (age > DAY_MS) return fail(`the duty process is up (pid ${pid}) but its last turn was ${ago(age)} ago`);
  return pass(`turned ${ago(age)} ago (pid ${pid})`);
}

export async function wakeNudge(ctx) {
  if (ctx.platform !== "darwin") return skip("wake-nudge runs under launchd, macOS only");
  if (!ctx.exists(join(ctx.home, "Library", "LaunchAgents", "com.trantor.wake-nudge.plist"))) {
    return fail("com.trantor.wake-nudge is not installed; trantor duty up installs it");
  }
  const polled = ctx.mtimeMs(join(ctx.busDir, "wake-nudge-cursor.json"));
  if (!polled) return fail("installed but has never polled (no wake-nudge-cursor.json)");
  const age = ctx.now - polled;
  if (age > WAKE_NUDGE_FRESH_MS) return fail(`installed but its last poll was ${ago(age)} ago`);
  return pass(`polled ${ago(age)} ago`);
}

export async function busDelivery(ctx) {
  const health = await hubHealth(ctx);
  if (!health) return fail(`the hub did not answer /health at ${ctx.hub || "(no hub configured)"}`);
  if (health.ok !== true) return fail("the hub answered /health without ok");
  if (health.persist && health.persist.ok === false) return fail(`the hub cannot persist messages: ${health.persist.lastError || "unknown error"}`);
  const duty = health.duty || {};
  if (duty.stuck > 0) return fail(`${duty.stuck} escalation(s) sit unread on the duty seat`);
  if (duty.queuedEscalations > 0) return fail(`${duty.queuedEscalations} escalation(s) are queued behind a dark duty seat`);
  return pass(`hub ok, ${health.messages ?? "?"} messages held, nothing stuck`);
}

function herdrAgents(ctx) {
  const out = ctx.exec("herdr", ["agent", "list"]);
  const agents = JSON.parse(out)?.result?.agents;
  if (!Array.isArray(agents)) throw new Error("herdr agent list returned no agents array");
  return agents;
}

function transcriptExists(ctx, sessionId) {
  const root = join(ctx.home, ".claude", "projects");
  return ctx.listDir(root).some((dir) => ctx.exists(join(root, dir, `${sessionId}.jsonl`)));
}

export async function chatWorkingState(ctx) {
  let agents;
  try { agents = herdrAgents(ctx); } catch (error) {
    if (error.code === "ENOENT") return skip("herdr is not installed on this machine");
    return fail(`herdr agent list did not answer: ${error.message}`);
  }
  if (!agents.length) return skip("herdr reports no agents to follow");
  const unlabeled = agents.filter((a) => !String(a.agent_status ?? "").trim());
  if (unlabeled.length) return fail(`${unlabeled.length} herdr agent(s) carry no agent_status, so the working line has nothing to follow`);
  const ids = agents.filter((a) => a.agent === "claude").map((a) => a.agent_session?.value).filter(Boolean);
  if (!ids.length) return pass(`${agents.length} agent(s) report a status; no Claude session ids to match`);
  const resolved = ids.filter((id) => transcriptExists(ctx, id)).length;
  if (!resolved) return fail(`none of ${ids.length} Claude session id(s) from herdr resolves to a transcript under ~/.claude/projects`);
  return pass(`${agents.length} agent(s) report a status; ${resolved}/${ids.length} Claude sessions resolve to a transcript`);
}

const PROMPT_GLYPH = "❯";
const PROMPT_ANCHOR = `${PROMPT_GLYPH} `;
const MAX_PANES_READ = 4;

export async function ccSuggestionPills(ctx) {
  let agents;
  try { agents = herdrAgents(ctx); } catch (error) {
    if (error.code === "ENOENT") return skip("herdr is not installed on this machine");
    return fail(`herdr agent list did not answer: ${error.message}`);
  }
  const idle = agents.filter((a) => a.agent === "claude" && a.agent_status !== "working" && a.pane_id).slice(0, MAX_PANES_READ);
  let claudeScreens = 0;
  for (const agent of idle) {
    let screen = "";
    try { screen = ctx.exec("herdr", ["pane", "read", agent.pane_id, "--source", "visible", "--format", "ansi"]); } catch { continue; }
    if (screen.includes(PROMPT_ANCHOR)) return pass(`pane ${agent.pane_id} shows the prompt line the pill parser reads`);
    if (screen.includes(PROMPT_GLYPH)) claudeScreens++;
  }
  if (claudeScreens) return fail(`${claudeScreens} idle Claude screen(s) show ${PROMPT_GLYPH} without the NBSP the suggestion parser anchors on; Claude Code changed its prompt line`);
  return skip("no idle Claude pane on screen to read");
}

const NPM_LATEST = "https://registry.npmjs.org/trantor/latest";
const GITHUB_RELEASES = "https://api.github.com/repos/sashabogi/trantor/releases?per_page=30";

export async function releaseInstall(ctx) {
  let latest;
  try { latest = await ctx.fetchJson(NPM_LATEST); } catch (error) { return fail(`the npm registry did not answer for trantor@latest: ${error.message}`); }
  if (!latest?.version || !latest?.dist?.tarball) return fail("trantor@latest on npm has no version or tarball");
  let releases;
  try { releases = await ctx.fetchJson(GITHUB_RELEASES); } catch (error) { return fail(`GitHub releases did not answer: ${error.message}`); }
  const app = (Array.isArray(releases) ? releases : []).find((r) => !r.draft && (r.assets || []).some((a) => /^Trantor_.*\.dmg$/.test(a.name || "")));
  if (!app) return fail("no GitHub release carries a Trantor_*.dmg, so trantor app install has nothing to download");
  const behind = ctx.installedVersion && ctx.installedVersion !== latest.version ? `, this machine runs ${ctx.installedVersion}` : "";
  return pass(`npm trantor@${latest.version}, app ${app.tag_name}${behind}`);
}

const ERROR_SCREEN = /failed to render|something went wrong/i;

export async function workspaceLayouts(ctx) {
  if (ctx.platform !== "darwin") return skip("the desktop app is macOS-only");
  let result;
  try { result = await ctx.appRead(); } catch (error) {
    if (error.code === "no_app") return skip("the desktop app is not open on this machine");
    return fail(`the app's read socket failed: ${error.message}`);
  }
  const text = String(result?.text || "").trim();
  if (!text) return fail("the app answered with an empty main window");
  const broken = ERROR_SCREEN.exec(text);
  if (broken) return fail(`the main window shows an error screen ("${broken[0]}")`);
  return pass(`main window renders (${text.split("\n").length} lines of text)`);
}

const APP_FILE_COMMIT = /^(?:(?:create|delete) .+ in the app|rename .+ to .+ in the app)$/;

/** Reads only commits reachable from HEAD made since the canary's last run (7 days on a first run).
 *  Never the reflog: a commit soft-reset off the branch is not in the operator's history (#14655). */
export async function fileActionsNoCommit(ctx) {
  const checkouts = [...new Set(ctx.knownProjects().map((p) => ctx.checkoutFor(p)).filter(Boolean))];
  if (!checkouts.length) return skip("no project checkout on this machine");
  const sinceMs = ctx.lastRunTs || (ctx.now || Date.now()) - 7 * 86400e3;
  const hits = [];
  for (const root of checkouts) {
    let subjects = "";
    try { subjects = ctx.exec("git", ["-C", root, "log", `--since=@${Math.floor(sinceMs / 1000)}`, "--format=%h %s", "HEAD"]); } catch { continue; }
    for (const line of subjects.split("\n")) {
      const [sha, ...rest] = line.trim().split(" ");
      if (APP_FILE_COMMIT.test(rest.join(" "))) hits.push(`${root}: ${sha} ${rest.join(" ")}`);
    }
  }
  const window = ctx.lastRunTs ? "since the last canary run" : "over 7 days";
  if (hits.length) return fail(`a file action committed in the operator's checkout: ${hits.slice(0, 3).join("; ")}${hits.length > 3 ? ` (+${hits.length - 3} more)` : ""}`);
  return pass(`no app file-action commits on HEAD in ${checkouts.length} checkout(s) ${window}`);
}

export async function launchers(ctx) {
  const dir = join(ctx.home, "Library", "LaunchAgents");
  if (ctx.platform !== "darwin" || !ctx.exists(dir)) return skip("no ~/Library/LaunchAgents (launchd is macOS-only)");
  const plists = ctx.listDir(dir).filter((n) => /^com\.trantor\..+\.plist$/.test(n));
  if (!plists.length) return skip("no com.trantor.* launch agents installed");
  const faults = [];
  for (const name of plists) {
    for (const finding of launcherPathFindings(plistPinnedPaths(ctx.readText(join(dir, name)) || ""))) {
      faults.push(`${name.replace(/\.plist$/, "")} ${finding.kind === "cellar" ? "pins a Cellar path" : "is missing"} ${finding.path}`);
    }
  }
  if (faults.length) return fail(faults.join("; "));
  return pass(`${plists.length} launch agent(s), every program path exists`);
}

// #14682: the dispatcher runbook may only name commands and routes the installed tree serves, so a
// renamed route or dropped subcommand fails the canary instead of leaving the operator a dead step.
const RUNBOOK = join("docs", "reference", "dispatcher.md");
const DISPATCHER_ROUTES = [join("hub", "routes", "dispatcher-operations.mjs"), join("hub", "routes", "dispatcher.mjs")];

export function runbookReferences(markdown) {
  const commands = new Set();
  const routes = new Set();
  const scripts = new Set();
  for (const [, span] of markdown.matchAll(/`([^`\n]+)`/g)) {
    const command = /^trantor ([a-z][a-z-]*)/.exec(span);
    if (command) commands.add(command[1]);
    const route = /^(?:(?:GET|POST) )?(\/dispatch(?:er)?\/[a-z/-]*[a-z])(?:[?*].*)?$/.exec(span);
    if (route && !route[1].includes("<")) routes.add(route[1]);
    const script = /^(?:node )?(bin\/[a-z-]+\.mjs)/.exec(span);
    if (script) scripts.add(script[1]);
  }
  return { commands: [...commands], routes: [...routes], scripts: [...scripts] };
}

export async function dispatcherRunbook(ctx) {
  const markdown = ctx.readText(join(ctx.root, RUNBOOK));
  if (markdown == null) return fail("the dispatcher reference is missing from this installation");
  const cli = ctx.readText(join(ctx.root, "bin", "cli.mjs")) || "";
  const routeSource = DISPATCHER_ROUTES.map((p) => ctx.readText(join(ctx.root, p)) || "").join("\n");
  const { commands, routes, scripts } = runbookReferences(markdown);
  const missing = [
    ...commands.filter((c) => !cli.includes(`case "${c}"`)).map((c) => `trantor ${c}`),
    ...routes.filter((r) => !routeSource.includes(`'${r}'`)).map((r) => `route ${r}`),
    ...scripts.filter((s) => !ctx.exists(join(ctx.root, s))),
  ];
  if (missing.length) return fail(`the runbook names what this tree does not serve: ${missing.join(", ")}`);
  return pass(`${commands.length} command(s), ${routes.length} route(s) and ${scripts.length} script(s) in the runbook all exist`);
}

// #14682: the planner's view fails closed. A reachable hub plans under a named policy; anything else
// is local-only with a named cause and no dispatch token, never a default that reads as a plan.
export async function dispatcherFailClosed(ctx) {
  let out;
  try { out = ctx.exec(ctx.node, [join(ctx.root, "bin", "capacity.mjs"), "--version", "1", "--json"]); } catch (error) {
    // A refusal exits 1 with its JSON on stdout; only a run with no output is a broken command.
    if (!error.stdout) return fail(`trantor capacity --version 1 --json did not answer: ${error.message.split("\n")[0]}`);
    out = String(error.stdout);
  }
  let view;
  try { view = JSON.parse(out); } catch { return fail("trantor capacity --version 1 --json printed something that is not JSON"); }
  if (view?.refused) return view.code ? pass(`the hub refused (${view.code}) and nothing was planned`) : fail("the hub refused the planning view without a code");
  if (view?.versioned === false && view.localOnly === false) return pass(`the hub has no planning view yet (${view.code || "display ledger only"}), nothing planned`);
  if (view?.localOnly === false) {
    if (!view.snapshotId || !view.policyVersion) return fail("the hub answered a planning view with no snapshot id or policy version");
    return pass(`hub plans under ${view.policyVersion} (snapshot ${String(view.snapshotId).slice(0, 14)})`);
  }
  if (view?.localOnly === true) {
    if (!view.reason) return fail("local-only capacity names no cause");
    if (view.dispatchToken) return fail(`local-only capacity (${view.reason}) still carries a dispatch token`);
    return pass(`local-only (${view.reason}), no dispatch token: fails closed`);
  }
  return fail("trantor capacity --version 1 --json answered neither a planning view nor a named local-only cause");
}

export function rebootRestore(ctx) {
  if (ctx.platform !== "darwin") return skip("reboot restore runs under launchd, macOS only");
  try {
    const status = rebootRestoreStatus(ctx);
    const detail = `${status.summary}; ${status.pathSummary}`;
    return status.issue ? fail(`${detail}; fix: ${RESTORE_FIX}`) : pass(detail);
  } catch (error) { return fail(`reboot restore state unreadable: ${error.message}`); }
}

export const PROBES = {
  "reboot-restore": rebootRestore,
  "duty-turns": dutyTurns,
  "wake-nudge": wakeNudge,
  "bus-delivery": busDelivery,
  "chat-working-state": chatWorkingState,
  "cc-suggestion-pills": ccSuggestionPills,
  "release-install": releaseInstall,
  "workspace-layouts": workspaceLayouts,
  "file-actions-no-commit": fileActionsNoCommit,
  launchers,
  "dispatcher-runbook": dispatcherRunbook,
  "dispatcher-fail-closed": dispatcherFailClosed,
};
