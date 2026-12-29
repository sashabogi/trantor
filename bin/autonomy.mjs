#!/usr/bin/env node
// `trantor autonomy` — read and set the three dials from the CLI.
//
// The app will grow a settings pane for this, but the CLI has to work on its own: crew.mjs asks
// this for the harness dial every time it starts your session, and a headless machine has no app.
import { resolveAutonomy as resolveWithMode, setAutonomy as setWithMode, loadAutonomy, AUTONOMY_PATH, DIRECT_AGENTS } from "../lib/autonomy.mjs";
import { signedGet } from "../hooks/lib/api.mjs";
import { resolveHub, resolveProject } from "../lib/project.mjs";
import { ownerIdentity } from "../lib/enroll.mjs";
import { sfetchJson } from "../lib/signed-fetch.mjs";

const D = "\x1b[2m", B = "\x1b[1m", R = "\x1b[0m";
const args = process.argv.slice(2);
const cmd = args[0] || "show";

function projectFlag() {
  const i = args.indexOf("--project");
  if (i >= 0 && args[i + 1]) return args[i + 1];
  if (args.includes("--global")) return null;
  return resolveProject(process.cwd());
}

// The mode lives on the hub; absence never turns automatic spending on.
const selectedProject = projectFlag();
const policy = selectedProject ? await signedGet(`/projects/${encodeURIComponent(selectedProject)}/git-policy`,
  { project: selectedProject, timeoutMs: 1500 }) : null;
const mode = policy?.ok ? policy.json?.mode : "developer";
const resolveAutonomy = (project, cfg = loadAutonomy()) => resolveWithMode(project, cfg, { mode: project ? mode : "developer" });
const setAutonomy = (project, patch) => setWithMode(project, patch, { mode });

const BOOLS = ["commit", "push", "deploy", "swapDeadSeat", "retryFailedTurn", "autoSwap"];
const ENUMS = { harness: ["prompt", "bypass"], baton: ["ask", "auto"], directAgents: DIRECT_AGENTS };

// #17851: this one lives on the hub, so one switch covers every machine and a seat cannot turn it.
async function checks(value) {
  const project = projectFlag();
  if (!project || ![undefined, "on", "off"].includes(value)) {
    console.error("usage: trantor autonomy checks [on|off] [--project P]"); process.exit(1);
  }
  const url = `${resolveHub(project)}/projects/${encodeURIComponent(project)}/checks`;
  const write = value && { payload: { on: value === "on" } };
  try {
    const res = await sfetchJson(url, { method: write ? "PUT" : "GET", ...write, identity: ownerIdentity(),
      signal: AbortSignal.timeout(8000) });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    console.log(`checks on finished cards: ${json.on ? "on" : "off"} for ${project}`);
    const c = json.counts;
    if (c) console.log(`${c.rounds} rounds · ${c.firstGreen} passed first time · ${c.fixed} fixed by the seat after a failure · `
      + `${c.gaveUp} given up · ${c.notSeat} not the seat's fault`);
  } catch (error) { console.error(`could not reach the setting: ${error.message}`); process.exit(1); }
}

if (cmd === "checks") {
  await checks(["on", "off"].includes(args[1]) || (args[1] && !args[1].startsWith("--")) ? args[1] : undefined);
} else if (cmd === "get") {
  // Machine-readable, one value, no decoration — crew.mjs reads this.
  const key = args[1];
  const a = resolveAutonomy(projectFlag() || "");
  if (!(key in a)) { console.error(`unknown dial '${key}'`); process.exit(1); }
  console.log(String(a[key]));
} else if (cmd === "set") {
  const key = args[1];
  let value = args[2];
  const project = projectFlag();
  if (BOOLS.includes(key)) {
    if (!["on", "off", "true", "false"].includes(value)) {
      console.error(`${key} takes on|off`); process.exit(1);
    }
    value = value === "on" || value === "true";
  } else if (ENUMS[key]) {
    if (!ENUMS[key].includes(value)) { console.error(`${key} takes ${ENUMS[key].join("|")}`); process.exit(1); }
  } else {
    console.error(`unknown dial '${key}' — one of: ${[...Object.keys(ENUMS), ...BOOLS].join(", ")}`);
    process.exit(1);
  }
  // #18106: an agent must not lift its own block. The app calls this CLI with both names removed.
  if (key === "directAgents" && value !== "block" && (process.env.TRANTOR_ORCH || process.env.TRANTOR_SEAT)) {
    console.error("Only the operator can loosen this, in Settings, Autonomy and permissions."); process.exit(1);
  }
  const out = setAutonomy(project, { [key]: value });
  console.log(`${key} = ${out[key]}${project ? ` for ${project}` : " (default for every project)"}`);
  // The dependencies can quietly refuse what was just asked for, so say when that happened rather
  // than letting the operator believe a dial is on.
  if (key === "push" && value === true && out.push === false) {
    console.log(`${D}push stayed off: it needs commit on first${R}`);
  }
  if (key === "deploy" && value === true && out.deploy === false) {
    console.log(`${D}deploy stayed off: it needs push on first${R}`);
  }
} else if (cmd === "json") {
  // The app reads through THIS, not by parsing autonomy.json itself. The dependency rules (push
  // implies commit, deploy implies push) live in one place, and a second implementation in Rust
  // would drift from it the first time either side changed.
  const project = projectFlag();
  const cfg = loadAutonomy();
  console.log(JSON.stringify({
    project,
    resolved: resolveAutonomy(project || "", cfg),
    defaults: resolveAutonomy("", { ...cfg, projects: {} }),
    overridden: project && cfg.projects?.[project] ? Object.keys(cfg.projects[project]) : [],
    path: AUTONOMY_PATH(),
  }));
} else if (cmd === "show" || cmd === "list") {
  const project = projectFlag();
  const a = resolveAutonomy(project || "");
  const cfg = loadAutonomy();
  const overridden = project && cfg.projects?.[project] ? Object.keys(cfg.projects[project]) : [];
  const mark = k => (overridden.includes(k) ? `${D} (set for ${project})${R}` : "");
  console.log(`${B}autonomy${R}${project ? ` · ${project}` : " · defaults"}`);
  console.log(`\n  ${B}harness${R}    ${a.harness}${mark("harness")}    ${D}whether YOUR claude asks before acting${R}`);
  console.log(`  ${D}what a crew AGENT may do unattended is the overseer's level, per project, on the hub${R}`);
  console.log(`  ${B}baton${R}      ${a.baton}${mark("baton")}    ${D}ask before a fresh session, or take over automatically after the turn${R}`);
  console.log(`  ${B}directAgents${R} ${a.directAgents}${mark("directAgents")}    ${D}a coding agent your session starts outside Trantor, as with codex exec${R}`);
  console.log(`\n  ${D}what Trantor does on your behalf:${R}`);
  for (const k of BOOLS) console.log(`  ${B}${k}${R}${" ".repeat(Math.max(1, 11 - k.length))}${a[k] ? "on" : "off"}${mark(k)}`);
  console.log(`\n${D}${AUTONOMY_PATH()}${R}`);
  console.log(`${D}trantor autonomy set commit on   ·   set harness bypass --global   ·   set directAgents block|warn|allow${R}`);
} else {
  console.log("usage: trantor autonomy [show] | get <dial> | set <dial> <value> [--project P | --global] | checks [on|off] [--project P]");
  process.exit(1);
}
