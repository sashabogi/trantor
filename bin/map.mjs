// trantor map make|update|show — the project map in plain words.
// make/update scan the project, group it into parts and name everything (through the naming
// agent the operator allowed, or with fallback names); show prints the map and its state.
// Data agreement with the screen: .agent-bus-out/contract files on the crew bus (#19034).
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { makeMap, acquireLock, mapSettings, statusInfo, recordError, estimateMap, quickEstimate, countQuoteOnce, endSaving, loadState, refreshEstimate } from "../lib/project-map/engine.mjs";
import { resolveProject } from "../lib/project.mjs";
import { pushMapToHub } from "../lib/project-map/hub-push.mjs";

/** This same command again, on its own beside this one. */
function aside(argv) {
  spawn(process.execPath, [fileURLToPath(import.meta.url), ...argv], { stdio: "ignore", detached: true }).unref();
}

export async function runMap(argv) {
  const [sub, ...rest] = argv;
  const args = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--json") args.json = true;
    else if (a === "--yes") args.yes = true;
    else if (a === "--quick") args.quick = true;
    else if (a === "--background") args.background = true;
    else if (a === "--project") args.project = rest[++i];
    else if (a === "--with") args.withAgent = rest[++i];
    else { console.error(`trantor map: unknown argument ${a}`); process.exitCode = 2; return; }
  }
  const project = args.project || resolveProject(process.cwd());
  if (sub === "make" && !args.yes && !process.stdin.isTTY) {
    // no terminal to ask in: asking would hang the run on a never-settling readline
    const msg = "trantor map make needs --yes when there is no terminal to ask in";
    if (args.json) console.log(JSON.stringify({ error: msg }));
    else console.error(msg);
    process.exitCode = 2;
    return;
  }
  // Only started by "show --quick": the numbers for the page, worked out while it is already open.
  if (sub === "quote") { countQuoteOnce({ root: process.cwd(), project }); return; }
  if (sub === "show") {
    const info = statusInfo(project, { root: process.cwd() });
    if (!args.json) {
      if (info.state === "none") console.log(`No map for ${project} on this machine. "trantor map make" writes one.`);
      else if (info.state === "making") console.log(`A map of ${project} is being made (${info.progress ? `${info.progress.done} of ${info.progress.total} named` : "starting"}). The map below is the old one until it is done.`);
      else console.log(`Map of ${project}: ${info.map.stats.files} files, ${info.map.parts.length} parts, ${info.map.stats.routes} requests the server answers.`);
      if (info.error) console.error(`Last run stopped: ${info.error}`);
    }
    if (args.json || info.state !== "none") {
      let answer;
      if (args.json) {
        // what a make would read, without a model call: the stored quote for a finished
        // map; a fresh quote only when no map exists at all (a full scan per poll while a
        // first map runs would be waste)
        let estimateOut = null, counting = null;
        try {
          estimateOut = await refreshEstimate(loadState(project)?.estimate || null);
          if (!estimateOut && info.state === "none" && args.quick) {
            ({ estimate: estimateOut, counting } = await quickEstimate({ root: process.cwd(), project, withAgent: args.withAgent }));
            if (counting) aside(["quote", "--project", project]);
          } else if (!estimateOut && info.state === "none") estimateOut = await estimateMap({ root: process.cwd(), project, withAgent: args.withAgent });
        } catch {}
        answer = { state: info.state, map: info.map, estimate: estimateOut, progress: info.progress, behind: info.behind, error: info.error };
        if (counting) answer.counting = counting;
      } else answer = info.map;
      if (answer) console.log(JSON.stringify(answer, null, 2));
    }
    if (!args.json && info.state === "none") process.exitCode = 1;
    return;
  }
  if ((sub === "update" || sub === "make") && args.background) {
    aside([sub, "--project", project, ...(args.withAgent ? ["--with", args.withAgent] : []), "--yes"]);
    if (args.json) console.log(JSON.stringify({ started: true }));
    else console.log(`${sub} of the ${project} map started in the background`);
    return;
  }
  if (sub !== "make" && sub !== "update") {
    console.error("usage: trantor map make|update|show [--project P] [--with codex|claude|kimi] [--json] [--yes] [--background]");
    process.exitCode = 2;
    return;
  }
  const release = acquireLock(project);
  if (!release) { console.error(`an update of the ${project} map is already running`); process.exitCode = 1; return; }
  try {
    const ask = sub === "make" && !args.yes ? async (est) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        const answer = await rl.question(`About to map ${est.files} files (${est.tokens ? `roughly ${est.tokens} tokens of code to read` : "small project"}). Name parts through an agent if one is allowed. Make the map? [y/N] `);
        return /^y(es)?$/i.test(answer.trim());
      } finally { rl.close(); }
    } : null;
    let result;
    try {
      result = await makeMap({ root: process.cwd(), project, yes: args.yes, withAgent: args.withAgent, ask, lastPhase: "saving" });
    } catch (e) {
      recordError(project, e?.message || e);
      throw e;
    }
    if (!result.made) {
      if (result.reason === "not-approved") console.log("Not making the map. Run again when you want it.");
      else {
        const why = result.error || (result.reason === "too-large" ? `The map would be ${result.bytes} bytes; the hub copy limit is smaller.` : `Could not make the map: ${result.reason}`);
        recordError(project, why);
        console.error(why);
      }
      process.exitCode = 1;
      return;
    }
    const settings = mapSettings(project);
    const named = result.byModel ? `named through ${args.withAgent || settings.namer}` : "fallback names (no naming agent set: projects.${project}.map.namer, or --with codex|claude|kimi)";
    if (args.json) console.log(JSON.stringify({ ok: true, map: result.map, mapFile: result.mapFile }, null, 2));
    else console.log(`Map of ${project}: ${result.map.stats.files} files, ${result.map.parts.length} parts, ${result.map.stats.routes} requests the server answers (${named}).\n${result.mapFile}`);
    const pushed = await pushMapToHub(project).catch((e) => ({ ok: false, error: String(e.message || e) }));
    if (!pushed?.ok) console.error(`hub copy: ${pushed?.error || "could not reach the hub"} (the map itself is saved)`);
  } finally {
    try { endSaving(project); } catch {}
    release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runMap(process.argv.slice(2));
}
