// #18151: the `--start` half of `trantor new`. It starts the orchestrator of a project this call creates and
// gives the shell that asked no hold on one that exists: nothing known is touched, no pane handle goes back.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureEnrolled as enrollTofu, loadIdentity, signedGet } from "../hooks/lib/api.mjs";
import { herdrBin } from "../bin/herdr-agent.mjs";
import { ensureEnrolled as enrollViaOwnerInvite } from "./enroll.mjs";
import { cleanLaunchEnv } from "./launch-env.mjs";
import { localCheckoutFor } from "./project.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const LIMIT = 100 * 1024;
// Each of these is set by an agent CLI or by Trantor in the shells of its agents.
const AGENT_MARKS = ["TRANTOR_ORCH", "TRANTOR_SEAT", "CLAUDECODE", "CODEX_THREAD_ID", "KIMI_SESSION_ID", "KIMI_CODE_SESSION_ID"];
// What the caller's shell says about its own project, beside the identity names every launch drops.
const CALLERS = ["CODEX_THREAD_ID", "KIMI_SESSION_ID", "KIMI_CODE_SESSION_ID", "CREW_HUB", "CREW_PERSONA", "CREW_AGENT",
  "RUNNER_SESSION", "TRANTOR_PROJECT", "TRANTOR_ORCHESTRATION_FILE", "TRANTOR_SWITCH_FRESH", "TRANTOR_HELPERS_KEPT"];

export const agentShell = (env = process.env) => AGENT_MARKS.some(key => env[key]);

/** Enrolls the identity a new project posts with: by owner invite, else first use on a local hub. */
export async function enrollGenesis(hub, session, name) {
  const identity = loadIdentity(session);
  const viaOwner = await enrollViaOwnerInvite(hub, identity, name, { timeoutMs: 8000, kind: "tool" });
  if (!viaOwner.ok && viaOwner.reason === "no-owner-key") await enrollTofu(session, identity, name, { kind: "tool" });
  else if (!viaOwner.ok) console.error(`genesis: enrollment via owner invite failed: ${viaOwner.reason}`);
}

const textOf = file => { try { return readFileSync(file, "utf8"); } catch { return ""; } };
const jsonOf = file => { try { return JSON.parse(readFileSync(file, "utf8")) ?? {}; } catch { return {}; } };

// Any record under this name means a project has run here: a start would take up its session or its dials.
function knownHere(name, env) {
  if (localCheckoutFor(name, homedir(), env)) return true;
  const bus = env.AGENT_BUS_DIR || env.RELAY_DATA_DIR || join(homedir(), ".agent-bus");
  const wanted = name.toLowerCase(), same = key => key.toLowerCase() === wanted;
  const rows = ["crew-windows.txt", "orch-sessions.txt"].flatMap(file => textOf(join(bus, file)).split("\n"));
  if (rows.some(row => same(row.split("\t")[0]))) return true;
  const config = jsonOf(join(bus, "config.json")), autonomy = jsonOf(join(bus, "autonomy.json"));
  if ([...Object.keys(config.hubs ?? {}), ...Object.keys(autonomy.projects ?? {})].some(same)) return true;
  const files = folder => { try { return readdirSync(join(bus, folder)); } catch { return []; } };
  return files("leaders").some(file => same(file.replace(/\.json$/, "")))
    || files("handoffs").some(file => same(file.replace(/-\d+\.json$/, "")));
}

// An unreachable hub says nothing either way: what this Mac knows then stands alone.
async function knownOnHub(name, hub) {
  const session = `genesis:${name}`;
  try {
    await enrollGenesis(hub, session, name);
    const listed = await signedGet("/projects", { session, project: name, timeoutMs: 8000 });
    return !!listed.json?.projects?.some(one => String(one.project).toLowerCase() === name.toLowerCase());
  } catch { return false; }
}

function kickoffRefusal(file) {
  if (!file || file.startsWith("--")) return "--start takes a kickoff file: trantor new <name> --start <kickoff file>";
  if (!existsSync(file)) return `kickoff file not found: ${file}`;
  const text = textOf(file);
  if (!text.trim()) return `kickoff file is empty or cannot be read: ${file}`;
  return Buffer.byteLength(text) > LIMIT ? `kickoff file is over ${LIMIT / 1024} KB: keep it short and name the input files in it` : "";
}

/** Why `--start` cannot go ahead, or "". Asked before anything is created. */
export async function startRefusal({ name, dir, hub, kickoffFile, adopt, permissions, env = process.env }) {
  const file = kickoffRefusal(kickoffFile);
  if (file) return file;
  if (adopt) return "--start is only for a new project, so it does not go with --adopt";
  if (agentShell(env) && permissions === "bypass") {
    return "a project an agent starts asks before it acts, so --permissions bypass is not taken from an agent shell. The operator can change it: trantor project permissions";
  }
  const open = "Send its orchestrator a message with relay_send, or open it in the Trantor app.";
  if (existsSync(dir)) return `--start is only for a new project, and "${dir}" already exists. ${open}`;
  if (knownHere(name, env) || await knownOnHub(name, hub)) return `--start is only for a new project, and "${name}" is already a project. ${open}`;
  return herdrBin() ? "" : "--start needs herdr (the pane host), which is not installed";
}

// Pane handles stay here: the shell that asked has no use for them but to reach into the pane.
const withoutHandles = text => text.replace(/herdr:\S+|\b[wW]\d+:p\w+/g, "its pane");

/** Opens the new project the way the app does, with nothing of the caller's identity. { ok, reason } */
export function startOrchestrator({ name, dir, kickoffFile, permissions, env = process.env }) {
  const clean = { ...cleanLaunchEnv(env) };
  for (const key of CALLERS) delete clean[key];
  // Where the bus and this machine's name live is no identity.
  for (const key of ["RELAY_DATA_DIR", "RELAY_HOST_ID"]) if (env[key]) clean[key] = env[key];
  // At the end: a herdr already on the PATH stays the one that is called.
  clean.PATH = `${clean.PATH}:${dirname(herdrBin())}`;
  const args = [join(ROOT, "bin/crew.mjs"), "open", name, "--kickoff", kickoffFile, ...(permissions === "ask" ? ["--permissions", "ask"] : [])];
  const opened = spawnSync(process.execPath, args, { cwd: dir, env: clean, encoding: "utf8", timeout: 120_000 });
  if (opened.status === 0) return { ok: true, reason: "" };
  const said = String(opened.stderr || opened.error?.message || "").trim().split("\n").filter(line => !line.startsWith("—"));
  return { ok: false, reason: withoutHandles(said.slice(-3).join(" ")).slice(0, 300) };
}
