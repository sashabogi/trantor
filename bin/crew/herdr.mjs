import { call, formatCommand, gridColumns, parseJsonOutput, runnerCommand } from "./core.mjs";
import { herdrReleaseArgs, herdrReportArgs, herdrSessionArgs } from "../../lib/herdr-integration.mjs";
import { dropState, readRows, recordState } from "./state.mjs";
import { livingPanes } from "./living.mjs";
import { dirname } from "node:path";
import { herdrTracking } from "../../lib/herdr-tracking.mjs";
import { typedCommand } from "../../lib/typed-command.mjs";

export function herdrCall(ctx, args) {
  return call("herdr", args, { env: ctx.env });
}

function requireHerdr(ctx, args, execute = herdrCall) {
  const result = execute(ctx, args);
  if (result.ok === false) {
    const detail = result.stderr || result.stdout || "no error output";
    throw new Error(`${formatCommand("herdr", args)} exited ${result.status}: ${detail}`);
  }
  return result;
}

export function workspaceList(ctx) {
  if (!ctx.have.herdr) return { proven: false, ids: new Set(), names: new Set(), items: [] };
  const result = herdrCall(ctx, ["workspace", "list"]);
  const parsed = parseJsonOutput(result.stdout);
  if (!result.ok || !parsed) return { proven: false, ids: new Set(), names: new Set(), items: [] };
  const list = Array.isArray(parsed) ? parsed : parsed.workspaces || parsed.result?.workspaces;
  const items = Array.isArray(list) ? list : [];
  return {
    proven: items.length > 0,
    answered: Array.isArray(list),   // #17823: an empty list is an answer too: herdr drops a workspace with its last pane
    ids: new Set(items.map(item => item.workspace_id || item.id).filter(Boolean)),
    names: new Set(items.map(item => item.label || item.name || item.custom_title).filter(Boolean)),
    items,
  };
}

export function createWorkspace(ctx, cwd, label) {
  const parsed = parseJsonOutput(requireHerdr(ctx, ["workspace", "create", "--cwd", cwd, "--label", label, "--no-focus"]).stdout);
  const result = parsed?.result || {};
  const workspace = result.workspace?.workspace_id || "";
  const pane = result.root_pane?.pane_id || "";
  if (!workspace || !pane) throw new Error("herdr workspace create returned no usable workspace and root pane");
  return { workspace, pane };
}

export function splitPane(ctx, pane, direction, cwd = "", execute = herdrCall) {
  const args = ["pane", "split"];
  if (pane) args.push(pane);
  args.push("--direction", direction, "--no-focus");
  if (cwd) args.push("--cwd", cwd);
  const parsed = parseJsonOutput(requireHerdr(ctx, args, execute).stdout);
  return parsed?.result?.pane?.pane_id || "";
}

// A pane herdr LISTS is not always a pane herdr can RUN (#7247: a restart kept w2:p8 in the
// layout, so list/get/rename answered, while read/process-info/run said pane_not_found). Rename
// is a layout question; process-info is the terminal question, and only a terminal hosts a session.
export function paneAlive(ctx, pane) {
  if (!pane) return false;
  return paneReadAlive(ctx, pane);
}

// Herdr can retain a layout row after its terminal has vanished. A readable pane is the
// authoritative liveness signal shared by CLI callers; process-info can report stale metadata.
export function paneReadAlive(ctx, pane) {
  if (!pane) return false;
  return herdrCall(ctx, ["pane", "read", pane, "--source", "recent-unwrapped"]).ok;
}

// A failed command is not evidence of absence (SSH may not have herdr on PATH).
export function paneGone(ctx, pane) {
  const result = herdrCall(ctx, ["pane", "list"]);
  const parsed = parseJsonOutput(result.stdout);
  const panes = Array.isArray(parsed) ? parsed : parsed?.panes || parsed?.result?.panes;
  if (!result.ok || !Array.isArray(panes)) throw new Error(`could not verify herdr pane ${pane}: ${result.stderr || "pane list unavailable"}`);
  return !panes.some(item => (item.pane_id || item.id) === pane);
}

export function workspacePane(ctx, workspace, preferredCwd) {
  const panes = listPanes(ctx);
  const matches = panes.filter(pane => (pane.workspace_id || pane.workspace || "") === workspace);
  const preferred = matches.filter(pane => (pane.cwd || "") === preferredCwd);
  const ordered = [...preferred, ...matches.filter(pane => !preferred.includes(pane))];
  for (const pane of ordered) {
    const id = pane.pane_id || pane.id || "";
    if (id && paneAlive(ctx, id)) return id;
  }
  return "";
}

// #13922: the herdr home(s) of the process RUNNING the crew CLI, when it itself sits in a pane —
// HERDR_WORKSPACE_ID names it, and a pane id embeds it (w2:p4Y lives in w2, #7247 forensics).
// Closing such a workspace kills this very shell and every sibling pane in it (the 11-20 remotehost
// incident: one workspace.close from inside a seat's test run took the whole crew down).
function callerHerdrHomes(ctx) {
  const env = ctx.env || {};
  const pane = String(env.HERDR_PANE_ID || "").trim();
  return new Set([String(env.HERDR_WORKSPACE_ID || "").trim(), pane ? pane.split(":")[0] : ""].filter(Boolean));
}

function refusal(what) {
  console.error(`  ✗ refusing to close herdr ${what}: it hosts this very process (own HERDR pane/workspace env). Close it from outside the crew, or set TRANTOR_CLOSE_OWN_WORKSPACE=1 to override.`);
}

export function closeWorkspace(ctx, id) {
  if (callerHerdrHomes(ctx).has(id) && String(ctx.env?.TRANTOR_CLOSE_OWN_WORKSPACE || "") !== "1") {
    refusal(`workspace ${id}`);
    return false;
  }
  if (ctx.dry) { console.log(`[dry] herdr workspace close ${id}`); return true; }
  return herdrCall(ctx, ["workspace", "close", id]).ok;
}

export function closePane(ctx, id) {
  if (id && String(ctx.env?.HERDR_PANE_ID || "").trim() === id && String(ctx.env?.TRANTOR_CLOSE_OWN_WORKSPACE || "") !== "1") {
    refusal(`pane ${id}`);
    return false;
  }
  if (ctx.dry) { console.log(`[dry] herdr pane close ${id}`); return true; }
  return herdrCall(ctx, ["pane", "close", id]).ok;
}

// Orchestrator panes: drop any state an older release pinned, then register identity only (#17435).
export function reportOrchestratorSession(ctx, pane, agent, { sessionId = "", resumeArgv = [] } = {}) {
  if (!pane) return;
  const calls = [herdrReleaseArgs({ pane, agent }), herdrSessionArgs({ pane, agent, sessionId, resumeArgv })].filter(a => a.length);
  for (const args of calls) {
    if (ctx.dry) console.log(`[dry] ${formatCommand("herdr", args)}`);
    else herdrCall(ctx, args);
  }
}

export function reportAgent(ctx, pane, agent, { sessionId = "", resumeArgv = [] } = {}) {
  if (!pane) return;
  const args = herdrReportArgs({ pane, agent, state: "working", sessionId, resumeArgv });
  if (ctx.dry) {
    console.log(`[dry] ${formatCommand("herdr", args)}`);
    return;
  }
  herdrCall(ctx, args);
}

export function runSeat(ctx, pane, agent, command) {
  if (ctx.dry) return;
  if (!pane) throw new Error(`herdr created no pane for ${agent}; the seat runner was not started`);
  requireHerdr(ctx, ["pane", "rename", pane, `${agent} · ${ctx.project}`]);
  requireHerdr(ctx, ["pane", "run", pane, typedCommand(`seat ${ctx.project} ${agent} ${pane}`, dirname(ctx.statePath), command)]);
}

function trackedWorkspace(ctx) {
  // #7285: duplicate rows of ONE workspace must dedupe — a takeover used to append a second row of
  // the live workspace, and slice(0,-1) then handed that live workspace to the stale list.
  const ids = [];
  for (const id of readRows(ctx).filter(row => row.project === ctx.project && row.kind === "herdrws").map(row => row.handle)) {
    const at = ids.indexOf(id);
    if (at >= 0) ids.splice(at, 1);
    ids.push(id);
  }
  return { reuse: ids.at(-1) || "", stale: ids.slice(0, -1) };
}

function listPanes(ctx) {
  const parsed = parseJsonOutput(herdrCall(ctx, ["pane", "list"]).stdout);
  return Array.isArray(parsed) ? parsed : parsed?.panes || parsed?.result?.panes || [];
}

// #7285: the workspaces hosting THIS project's tracked orchestrator pane. Herdr pane ids embed
// their workspace (#7247 forensics: 'w2:p4Y' lived in w2), so the handle prefix names the home
// without a round trip; when herdr answers, the pane list is a second opinion (stub ids carry no
// prefix). Closing such a workspace kills the orchestrator's shell.
function orchPaneWorkspaces(ctx) {
  const recorded = readRows(ctx).filter(row => row.project === ctx.project && row.kind === "orch").map(row => row.handle);
  const handles = recorded.length || ctx.dry ? recorded : livingPanes(ctx, ctx.project).map(one => one.pane);
  if (!handles.length) return new Set();
  const spaces = new Set(handles.map(handle => handle.split(":")[0]).filter(Boolean));
  if (ctx.dry) return spaces;
  const tracked = new Set(handles);
  for (const pane of listPanes(ctx)) {
    if (!tracked.has(pane.pane_id || pane.id || "")) continue;
    const space = pane.workspace_id || pane.workspace || "";
    if (space) spaces.add(space);
  }
  return spaces;
}

// #17823: true only when herdr answered and does not list it. No answer proves nothing.
export function workspaceGone(live, id) {
  return Boolean(id && live.answered && !live.ids.has(id));
}

function prepareWorkspace(ctx, prune) {
  const tracked = trackedWorkspace(ctx);
  if (ctx.swap) return tracked.reuse;
  const orchSpaces = orchPaneWorkspaces(ctx);
  for (const id of tracked.stale) {
    // #7285: never close reuse itself, nor a workspace hosting the tracked orch pane — `up` once
    // killed its own orchestrator that way. The row stays: the workspace is still live.
    if (id === tracked.reuse || orchSpaces.has(id)) continue;
    console.log(`  → closing stale stacked crew workspace for ${ctx.project} (${id})`);
    // #13922: a refused close (the caller's own home) leaves the workspace live, so its row stays.
    if (closeWorkspace(ctx, id)) dropState(ctx, ctx.project, "herdrws", "", id);
  }
  if (tracked.stale.length) prune();
  if (ctx.dry) return tracked.reuse;
  let reuse = tracked.reuse;
  const listed = workspaceList(ctx);
  if (workspaceGone(listed, reuse)) {
    console.log(`  → crew workspace ${reuse} of ${ctx.project} is closed; starting a new one`);
    dropState(ctx, ctx.project, "herdrws", "", reuse);
    reuse = "";
  }
  const live = listed.items.filter(item => [item.label, item.name, item.custom_title].includes(`trantor:${ctx.project}`));
  for (const item of live) {
    const id = item.workspace_id || item.id || "";
    if (!id || id === reuse || readRows(ctx).some(row => row.handle === id)) continue;
    if (!reuse) {
      console.log(`  → adopting existing untracked crew workspace for ${ctx.project} (${id})`);
      reuse = id;
      recordState(ctx, ctx.project, "herdrws", "__ws__", id);
    } else if (orchSpaces.has(id)) {
      // #7285: a labeled workspace hosting the tracked orch pane is the orchestrator's home, not a
      // stray — adopt it, never close it (the #7285 rule extends past the stale loop).
      console.log(`  → adopting the crew workspace hosting the tracked orchestrator for ${ctx.project} (${id})`);
      reuse = id;
      recordState(ctx, ctx.project, "herdrws", "__ws__", id);
    } else {
      console.log(`  → closing stray crew workspace for ${ctx.project} (${id})`);
      closeWorkspace(ctx, id);
    }
  }
  return reuse;
}

function replacementPane(ctx, workspace, spec, hostPane, resolve) {
  const seat = resolve(spec);
  if (!seat) return null;
  const old = readRows(ctx).filter(row => row.project === ctx.project && row.kind === "herdr" && row.persona === (seat.persona || seat.agent)).at(-1)?.handle || "";
  let pane;
  if (ctx.dry) {
    console.log(`[dry] herdr: reuse workspace ${workspace} — pane split for ${(seat.persona || seat.agent)}${old ? ` (replacing ${old})` : ""}`);
    pane = `%DRYT${spec.index}`;
  } else {
    pane = splitPane(ctx, hostPane, "right", ctx.dir);
    runSeat(ctx, pane, (seat.persona || seat.agent), runnerCommand(ctx, seat.agent, seat.model, seat.effort, seat.persona));
  }
  if (old) {
    // #13922: a refused/failed close leaves the old pane live, so its row stays with it.
    if (closePane(ctx, old)) dropState(ctx, ctx.project, "herdr", (seat.persona || seat.agent));
  }
  return { ...seat, pane };
}

export function spawnHerdr(ctx, specs, resolve, prune) {
  const reuse = prepareWorkspace(ctx, prune);
  let workspace = reuse;
  let hostPane = "";
  if (reuse) {
    hostPane = ctx.dry ? `%DRYHOST(${reuse})` : workspacePane(ctx, reuse, ctx.dir);
    if (!hostPane) throw new Error(`trantor up: workspace ${reuse} has no live pane to host crew seats`);
  }
  const panes = [];
  const columns = gridColumns(specs.length);
  for (let index = 0; index < specs.length; index += 1) {
    const spec = { value: specs[index], index };
    let seat;
    if (reuse) seat = replacementPane(ctx, workspace, spec, panes.at(-1) || hostPane, value => resolve(value.value));
    else seat = freshPane(ctx, workspace, spec, panes, columns, resolve);
    if (!seat) continue;
    workspace = seat.workspace || workspace;
    panes.push(seat.pane);
    reportAgent(ctx, seat.pane, seat.agent);
    recordState(ctx, ctx.project, "herdr", (seat.persona || seat.agent), seat.pane, seat);
    console.log(`  → ${(seat.persona || seat.agent)} seat in herdr workspace (${ctx.project})`);
  }
  console.log(`— crew grouped in herdr: ONE workspace for ${ctx.project}, seats as named panes in its server. Teardown (this project only): trantor down —`);
}

function freshPane(ctx, workspace, spec, panes, columns, resolve) {
  const seat = resolve(spec.value);
  if (!seat) return null;
  const command = runnerCommand(ctx, seat.agent, seat.model, seat.effort, seat.persona);
  let pane = "";
  if (spec.index === 0) {
    if (ctx.dry) {
      console.log(`[dry] herdr: workspace create (cwd ${ctx.dir}) --label 'trantor:${ctx.project}' → root pane + run '${command}'`);
      workspace = "%DRYWS";
      pane = "%DRYT0";
    } else ({ workspace, pane } = createWorkspace(ctx, ctx.dir, `trantor:${ctx.project}`));
    recordState(ctx, ctx.project, "herdrws", "__ws__", workspace);
  } else {
    const firstRow = Math.floor(spec.index / columns) === 0;
    const direction = firstRow ? "right" : "down";
    const target = panes[firstRow ? spec.index - 1 : spec.index - columns] || "";
    if (ctx.dry) {
      console.log(`[dry] herdr: pane split ${target || "<focused>"} --direction ${direction} + run '${command}'`);
      pane = `%DRYT${spec.index}`;
    } else pane = splitPane(ctx, target, direction, ctx.dir);
  }
  runSeat(ctx, pane, (seat.persona || seat.agent), command);
  return { ...seat, pane, workspace };
}

export function paneHasAgent(ctx, pane) {
  const result = herdrCall(ctx, ["agent", "list"]);
  return result.ok && result.stdout.includes(`\"pane_id\":\"${pane}\"`);
}

export function createHerdrAdapter(ctx) {
  return {
    closeWorkspace: id => closeWorkspace(ctx, id),
    closePane: id => closePane(ctx, id),
    liveWorkspaces: () => workspaceList(ctx),
    listedPanes: () => herdrTracking(ctx.env).panes,
    paneAlive: pane => paneAlive(ctx, pane),
    paneGone: pane => paneGone(ctx, pane),
  };
}
