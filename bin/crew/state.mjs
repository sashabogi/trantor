import { createInterface } from "node:readline/promises";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { changeRows, parseRow, rowsIn } from "../../lib/crew-rows.mjs";
import { livingPanes } from "./living.mjs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { seatProcesses, signalProcesses } from "./processes.mjs";
import { call, listPids, run } from "./core.mjs";
import { hostId } from "../../lib/project.mjs";
import { seatWorktreeDir } from "../../lib/seat-worktree.mjs";
import { takeMachine } from "./remote-up.mjs";
import { DOWN_HERE_ENV, notRunningHere, stopElsewhere } from "./remote-down.mjs";
import { signedPost } from "../../hooks/lib/api.mjs";
import { statePathFor as dockerStatePathFor, sweep as dockerSweep } from "../../lib/docker-janitor.mjs";

export { parseRow };
export const readRows = ctx => rowsIn(ctx.statePath);

/** The only way crew commands write the rows: change gets the rows of this moment and returns the new ones. */
export function editRows(ctx, change) {
  if (!ctx.dry) changeRows(ctx.statePath, change);
}

const sameRow = (a, b) => a.project === b.project && a.kind === b.kind && a.persona === b.persona && a.handle === b.handle;
const matches = (row, project, kind, agent = "", handle = "") => row.project === project && row.kind === kind &&
  (!agent || row.persona === agent) && (!handle || row.handle === handle);
const newRow = (project, kind, persona, handle, metadata = {}) => ({ project, kind, persona, agent: metadata.agent || persona, model: metadata.model || "", handle });

export function recordState(ctx, project, kind, persona, handle, metadata = {}) {
  const row = newRow(project, kind, persona, handle, metadata);
  // #7285: an exact duplicate carries no new fact, and a doubled herdrws row is how `up` came to
  // see the live workspace as its own stale copy. One row per fact — refuse the push.
  editRows(ctx, rows => (rows.some(one => sameRow(one, row)) ? null : [...rows, row]));
}

export function dropState(ctx, project, kind, agent = "", handle = "") {
  editRows(ctx, rows => rows.filter(row => !matches(row, project, kind, agent, handle)));
}

/** One row of this kind for the project, in one step: nobody ever reads the moment without it. */
export function replaceState(ctx, project, kind, persona, handle) {
  editRows(ctx, rows => [...rows.filter(row => !matches(row, project, kind)), newRow(project, kind, persona, handle)]);
}

// #9778: a seat going down releases the containers its runner recorded — `docker stop` only,
// never rm, never volumes; docker absent skips silently. Same kill-switch as the process kill.
async function stopSeatContainers(ctx, project, agent) {
  if (ctx.dry || ctx.env?.CREW_NO_PROC_KILL === "1" || !project || !agent) return;
  const r = dockerSweep({ path: dockerStatePathFor(agent, project), owner: `${agent}:${project}` });
  if (r.skipped || !r.stopped.length) return;
  console.log(`  🧹 ${agent}:${project} — stopped ${r.stopped.length} container(s): ${r.stopped.join(", ")}`);
  try {
    const { signedPost } = await import("../../hooks/lib/api.mjs");
    await signedPost("/send", { from: `${hostId()}:${project}`, to: "all", kind: "status", project,
      text: `🧹 ${agent}:${project} torn down — stopped ${r.stopped.length} container(s): ${r.stopped.join(", ")}` }, { project });
  } catch {}
}

async function killSeatProcesses(ctx, project, agent) {
  if (ctx.env.CREW_NO_PROC_KILL === "1" || !project || !agent) return;
  await stopSeatContainers(ctx, project, agent);
  if (!ctx.dry) signalProcesses(seatProcesses(ctx, project, agent), "SIGKILL");
  const patterns = [`seats/${project}-${agent}\\.sh`, `crew-runner\\.mjs ${agent} .*/${project}$`];
  for (const pattern of patterns) {
    for (const pid of listPids(pattern)) run(ctx, "kill", ["-9", pid], { rendered: `kill -9 ${pid} 2>/dev/null` });
  }
}

function killTerminal(ctx, handle) {
  if (!handle) return;
  const tty = call("osascript", ["-e", `tell application \"Terminal\" to get tty of (first window whose id is ${handle})`]).stdout;
  if (tty) {
    const processes = call("ps", ["-t", tty.replace("/dev/", ""), "-o", "pid="]).stdout.split(/\s+/).filter(Boolean);
    for (const pid of processes) run(ctx, "kill", ["-9", pid], { rendered: `kill -9 ${pid} 2>/dev/null` });
  }
  run(ctx, "osascript", ["-e", `tell application \"Terminal\" to close (first window whose id is ${handle})`]);
}

function usage(project) {
  console.log(`usage: trantor down [<agent>...] [--machine <local-id>] [--all] [--yes] [--fleet]\n  trantor down              tear down THIS project's crew (${project})\n  trantor down codex glm    tear down only those seats in this project\n  trantor down --all --yes  tear down all seats in THIS project\n  trantor down --fleet      print the fleet plan, then type STOP ALL PROJECTS to confirm\n  Worktrees and all local files are kept when seats stop.`);
}

function parseDownArgs(ctx, args) {
  const parsed = { all: false, fleet: false, yes: false, agents: [] };
  for (const arg of args) {
    if (arg === "--all") parsed.all = true;
    else if (arg === "--fleet") parsed.fleet = true;
    else if (arg === "--yes" || arg === "-y") parsed.yes = true;
    else if (arg === "--help" || arg === "-h") { usage(ctx.project); return { help: true }; }
    else if (arg.startsWith("--")) {
      console.log(`trantor down: unknown flag '${arg}'`);
      usage(ctx.project);
      return { error: true };
    } else parsed.agents.push(arg);
  }
  return parsed;
}

async function closeRow(ctx, row, selected, orchProjects, adapters, tmuxClosed) {
  const perSeat = selected.length > 0;
  const hasOrch = orchProjects.has(row.project);
  if (row.kind === "cmuxws" && !perSeat && !hasOrch) adapters.cmux.closeWorkspace(row.handle);
  if (row.kind === "cmux" && (perSeat || hasOrch)) adapters.cmux.closePane(row.handle);
  if (row.kind === "herdrws" && !perSeat && !hasOrch) adapters.herdr.closeWorkspace(row.handle);
  if (row.kind === "herdr" && (perSeat || hasOrch)) adapters.herdr.closePane(row.handle);
  if (row.kind === "tmux") closeTmux(ctx, row, perSeat, tmuxClosed);
  if ((row.kind === "win" || row.kind === "attach") && !(perSeat && row.kind === "attach")) killTerminal(ctx, row.handle);
  if (!["cmuxws", "attach", "herdrws", "orch"].includes(row.kind)) await killSeatProcesses(ctx, row.project, row.persona);
}

function closeTmux(ctx, row, perSeat, seen) {
  if (perSeat) {
    run(ctx, "tmux", ["kill-pane", "-t", row.handle], { rendered: `tmux kill-pane -t '${row.handle}' 2>/dev/null` });
    return;
  }
  const session = `trantor:${row.project}`;
  if (seen.has(session)) return;
  seen.add(session);
  run(ctx, "tmux", ["kill-session", "-t", session], { rendered: `tmux kill-session -t '${session}' 2>/dev/null` });
}

// `session` (#14856) names the signer a remote swap resolved. When the hub refuses it (a human key
// with write but not owner rights may not remove another seat's row) the usual signer is tried.
export async function unregisterSeat(ctx, project, persona, { session = "" } = {}) {
  const path = project === ctx.project ? `${ctx.hub}/unregister` : "/unregister";
  if (session) {
    const response = await signedPost(path, { session: `${persona}:${project}`, project }, { project, session });
    if (response.ok && response.json?.ok) return response.json;
  }
  let ownerIdentity = "";
  try {
    const configPath = join(ctx.env?.AGENT_BUS_DIR || process.env.AGENT_BUS_DIR || join(ctx.home || homedir(), ".agent-bus"), "config.json");
    ownerIdentity = JSON.parse(readFileSync(configPath, "utf8")).ownerIdentity || "";
  } catch {}
  const response = await signedPost(path, { session: `${persona}:${project}`, project }, {
    project,
    ...(ownerIdentity ? { session: ownerIdentity } : { session: `${persona}:${project}` }),
  });
  if (!response.ok || !response.json?.ok) throw new Error(response.json?.error || response.reason || `hub HTTP ${response.status}`);
  return response.json;
}

function localProcess(ctx, processes, persona) {
  try { return processes(ctx, ctx.project, persona).length > 0; }
  catch { return false; }
}

async function confirmFleetStop() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try { return await prompt.question("Type STOP ALL PROJECTS to tear down the listed fleet: ") === "STOP ALL PROJECTS"; }
  finally { prompt.close(); }
}

export async function down(ctx, args, adapters, { unregister = unregisterSeat, processes = seatProcesses, elsewhere = stopElsewhere, confirmFleet = confirmFleetStop } = {}) {
  const placement = takeMachine(args);
  if (placement.machine) throw new Error("down --machine requires the local machine ID. Omit --machine to find a seat on the bus.");
  const options = parseDownArgs(ctx, placement.args);
  if (options.help) return 0;
  if (options.error) return 1;
  const rows = readRows(ctx);
  if (!rows.length && !options.agents.length) { console.log("no tracked crew windows"); return 0; }
  const scoped = rows.filter(row => (options.fleet || row.project === ctx.project) && (!options.agents.length || options.agents.includes(row.persona)));
  const scope = options.fleet ? "all projects" : `project \"${ctx.project}\"`;
  if (!scoped.length && !options.agents.length) { console.log(`nothing to tear down for ${scope}`); return 0; }
  console.log(`— tearing down (${scope}):`);
  for (const row of scoped) if (!["attach", "cmuxws", "herdrws", "orch"].includes(row.kind)) console.log(`  • ${row.project || "<legacy>"} · ${row.persona} (${row.kind})`);
  if (options.fleet && !ctx.dry && !await confirmFleet()) {
    console.log("— fleet teardown cancelled; type STOP ALL PROJECTS at the prompt to confirm (--yes cannot bypass it)");
    return 1;
  }
  const orchProjects = new Set(rows.filter(row => row.kind === "orch").map(row => row.project));
  if (!ctx.dry) for (const project of new Set(scoped.filter(row => row.kind === "herdrws").map(row => row.project))) {
    if (orchProjects.has(project)) continue;
    // #17989: a lost row does not make a living session a leftover.
    const living = livingPanes(ctx, project);
    for (const { pane, what } of living) console.log(`  ${what} of ${project} still runs in pane ${pane}: its workspace stays open`);
    if (living.length) orchProjects.add(project);
  }
  const tmuxClosed = new Set();
  for (const row of scoped) await closeRow(ctx, row, options.agents, orchProjects, adapters, tmuxClosed);
  const stays = row => !scoped.some(one => sameRow(one, row)) || (orchProjects.has(row.project) && ["herdrws", "cmuxws", "orch"].includes(row.kind));
  const kept = rows.filter(stays);
  editRows(ctx, now => now.filter(stays));
  const seatRows = scoped.filter(row => !["attach", "cmuxws", "herdrws", "orch"].includes(row.kind));
  const failures = [];
  // #14843: a requested seat with no row here may be live on another machine. Stop it there, or
  // fail with the reason; deleting a live seat's hub row is not a stop.
  const remoteStopped = [];
  const staleSeats = [];
  for (const persona of options.agents.filter(persona => !scoped.some(row => row.persona === persona))) {
    if (!ctx.dry && !localProcess(ctx, processes, persona)) {
      if (placement.local || ctx.env?.[DOWN_HERE_ENV] === "1") { failures.push(notRunningHere(persona)); continue; }
      const remote = await elsewhere(ctx, persona);
      if (remote?.error) { failures.push(remote.error); continue; }
      if (remote?.stopped) { remoteStopped.push(`${persona} (on ${remote.machine})`); continue; }
    }
    staleSeats.push({ project: ctx.project, persona, stale: true });
  }
  const seats = new Map([...seatRows, ...staleSeats].map(row => [`${row.project}/${row.persona}`, row]));
  for (const row of seats.values()) {
    if (!row.project) continue;
    if (ctx.dry) { console.log(`[dry] unregister ${row.persona}:${row.project}`); continue; }
    try {
      const result = await unregister(ctx, row.project, row.persona);
      if (row.stale) console.log(result.removed ? `  removed a stale seat row: ${row.persona}:${row.project}` : `  no hub seat row: ${row.persona}:${row.project}`);
    } catch (error) {
      failures.push(`${row.persona}:${row.project}: hub row removal failed, retry Stop: ${error.message}`);
      console.error(`  ${row.persona}:${row.project}: hub row removal failed: ${error.message}`);
    }
  }
  if (!ctx.dry) {
    const logDir = join(dirname(ctx.statePath), "logs");
    mkdirSync(logDir, { recursive: true });
    for (const row of new Map(seatRows.map(row => [`${row.project}/${row.persona}`, row])).values()) {
      appendFileSync(join(logDir, `${row.persona}-${row.project}.jsonl`),
        `${JSON.stringify({ ts: Date.now(), agent: row.persona, project: row.project, stopped: true })}\n`);
    }
  }
  // #16069: stopping a seat must preserve its local outputs, including ignored files
  // that Git considers disposable when removing an otherwise clean worktree.
  for (const row of seats.values()) {
    if (!row.project) continue;
    const path = seatWorktreeDir(row.project, row.persona, ctx.home || homedir());
    if (existsSync(path)) console.log(`  ${ctx.dry ? "[dry] " : ""}worktree kept (stop preserves local files): ${path}`);
  }
  if (failures.length) {
    console.log(`— stop incomplete: ${failures.join("; ")}`);
    return 1;
  }
  if (options.agents.length) {
    const stopped = [...new Set([...seatRows.map(row => row.persona), ...remoteStopped])];
    const remaining = [...new Set(kept.filter(row => row.project === ctx.project &&
      !["attach", "cmuxws", "herdrws", "orch"].includes(row.kind)).map(row => row.persona))];
    console.log(`— ${stopped.join(", ") || options.agents.join(", ")} stopped${remaining.length ? ` (${remaining.join(", ")} still running)` : ""} (${scope})`);
  } else console.log(`— crew torn down (${scope})`);
  return 0;
}

function terminalAlive(row) {
  return Boolean(call("osascript", ["-e", `tell application \"Terminal\" to get id of (first window whose id is ${row.handle})`]).stdout);
}

export function prune(ctx, adapters) {
  const rows = readRows(ctx);
  if (!rows.length || ctx.dry) return;
  const cmuxLive = adapters.cmux.liveWorkspaces();
  const herdrLive = adapters.herdr.liveWorkspaces();
  // Asking each pane takes time, so only what was found dead is taken out of the rows as they are by then.
  const dead = rows.filter(row => !lives(row));
  if (dead.length) editRows(ctx, now => now.filter(row => !dead.some(one => sameRow(one, row))));

  function lives(row) {
    if (["win", "attach"].includes(row.kind)) return terminalAlive(row);
    if (row.kind === "tmux") return call("tmux", ["has-session", "-t", `trantor:${row.project}`]).ok;
    if (row.kind === "cmuxws") return !cmuxLive.proven || cmuxLive.ids.has(row.handle);
    if (row.kind === "cmux") return !cmuxLive.proven || cmuxLive.names.has(`trantor:${row.project}`);
    if (row.kind === "herdrws") return !(herdrLive.proven || herdrLive.answered) || herdrLive.ids.has(row.handle);
    // Workspace first (the cmux 0.17.61 lesson: pane ids there were not a liveness fact), then
    // the one per-pane fact herdr does state plainly: a pane whose terminal is gone answers
    // process-info with pane_not_found. A pane that merely hosts a shell stays.
    if (["herdr", "orch"].includes(row.kind)) {
      if (!herdrLive.proven) return !herdrLive.answered || !adapters.herdr.paneAlive || adapters.herdr.paneAlive(row.handle);
      return herdrLive.names.has(`trantor:${row.project}`) && (!adapters.herdr.paneAlive || adapters.herdr.paneAlive(row.handle));
    }
    return true;
  }
}

export function reapSeat(ctx, agent) {
  const escapedDir = ctx.dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const pid of listPids(`crew-runner\\.mjs ${agent} ${escapedDir}$`)) {
    run(ctx, "kill", ["-9", pid], { rendered: `kill -9 ${pid} 2>/dev/null` });
  }
}
