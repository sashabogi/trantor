#!/usr/bin/env node
// trantor intake list | start <name> | file <project> — the owner's decision on Capture tickets
// that arrived without a project (#16685). `start` runs the one genesis, then files the cards.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkoutFor, hostId } from "../lib/project.mjs";
import { registeredOrchestrator } from "../lib/orchestrator-target.mjs";
import { resolveOwnerIdentity } from "../lib/identity.mjs";
import { readBundle } from "../lib/capture/bundle.mjs";
import { copyBundle } from "../lib/capture/handoff.mjs";
import { hubClient, intakeHub } from "../lib/capture/hub-client.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const USAGE = "Usage: trantor intake list [--all] [--json] | start <name> [--permissions ask|bypass] [--dir <parent>] [--brief <file>] [--only <ids>] [--json] | file <project> [--only <ids>] [--json]";
const VALUE_FLAGS = ["--permissions", "--dir", "--brief", "--only"];
const args = process.argv.slice(2);
const json = args.includes("--json");
const flags = new Map();
const positional = [];
function parseArgs() {
  for (let i = 0; i < args.length; i++) {
    if (VALUE_FLAGS.includes(args[i])) flags.set(args[i], args[++i]);
    else if (!args[i].startsWith("--")) positional.push(args[i]);
    else if (args[i] !== "--json" && args[i] !== "--all") throw new Error(`Unknown option ${args[i]}. ${USAGE}`);
  }
}

function onlyIds() {
  if (!flags.has("--only")) return null;
  const ids = String(flags.get("--only")).split(",").map(Number);
  if (!ids.length || ids.some(id => !Number.isInteger(id) || id <= 0)) throw new Error("--only takes intake ids, e.g. --only 3,4");
  return ids;
}

// Genesis is `trantor new` itself: one creator, so a project started from the intake is
// indistinguishable from one started by hand. Its questions reach the terminal untouched.
function genesis(name) {
  const passed = ["--permissions", "--dir", "--brief"].flatMap(flag => flags.has(flag) ? [flag, flags.get(flag)] : []);
  const run = spawnSync(process.execPath, [join(ROOT, "bin", "new.mjs"), name, "--json", ...passed], {
    encoding: "utf8", stdio: ["inherit", "pipe", process.stdin.isTTY ? "inherit" : "pipe"],
  });
  if (run.status !== 0) throw new Error((run.stderr || "").trim() || `trantor new ${name} exited ${run.status}`);
  const created = JSON.parse(run.stdout.trim().split("\n").pop());
  if (created.card === null) throw new Error(`${name} was created at ${created.dir}, but the hub did not record it; nothing was filed. When the hub answers, run: trantor intake file ${name}`);
  return created;
}

// The screenshots live only on the Mac that recorded them. When this is that Mac, the bundle
// moves into the checkout exactly as a project hand-off would have placed it.
function copyBundles(rows, checkout, errors) {
  const bundles = {};
  if (!checkout) return bundles;
  for (const row of rows) {
    if (bundles[row.session.id] || row.machine !== hostId() || !existsSync(row.bundle)) continue;
    try { bundles[row.session.id] = copyBundle(row.bundle, checkout, readBundle(row.bundle)); }
    catch (error) { errors.push(`Bundle ${row.session.id} was not copied: ${error.message}`); }
  }
  return bundles;
}

async function tellOrchestrator(request, sender, project, rows, filed) {
  const to = registeredOrchestrator((await request(`/peers?project=${encodeURIComponent(project)}`)).peers, { project });
  if (!to) return null;
  let last = null;
  for (const session of new Map(rows.map(row => [row.session.id, row.session])).values()) {
    const cards = rows.filter(row => row.session.id === session.id).map(row => `#${filed.get(row.intake_id)}`);
    last = (await request("/send", { project, from: sender, to, key: `capture:${session.id}`, kind: "delivery", text: `Capture session ${session.title}: ${cards.length} cards from the hub intake (${cards.join(", ")}).` })).id;
  }
  return { state: "done", id: last };
}

async function decide(request, sender, target, started) {
  const ids = onlyIds();
  const waiting = (await request("/intake")).tickets;
  const rows = ids ? waiting.filter(row => ids.includes(row.intake_id)) : waiting;
  const absent = (ids ?? []).filter(id => !waiting.some(row => row.intake_id === id));
  if (absent.length) throw new Error(`Not waiting in the intake: ${absent.join(", ")}`);
  if (!rows.length) throw new Error("No tickets are waiting in the intake");
  const errors = [];
  const created = started ? genesis(target) : null;
  const bundles = copyBundles(rows, created?.dir ?? checkoutFor(target), errors);
  const result = await request("/intake/file", { project: target, ids: rows.map(row => row.intake_id), started, by: sender, bundles });
  const filed = new Map(result.tickets.map(ticket => [ticket.intake_id, ticket.card]));
  let message = null;
  try { message = await tellOrchestrator(request, sender, result.project, rows, filed); }
  catch (error) { errors.push(`Cards were filed, but the orchestrator was not told: ${error.message}`); }
  const output = { project: result.project, started };
  if (created) { output.dir = created.dir; output.genesis_card = created.card; }
  return { ...output, approval: result.approval, tickets: result.tickets, message, errors, code: errors.length ? 2 : 0 };
}

function printList(tickets) {
  if (!tickets.length) return console.log("The intake is empty.");
  for (const row of tickets) console.log(`#${row.intake_id}  ${row.state === "filed" ? `filed → ${row.project} #${row.card}` : "waiting"}  ${row.recorded_by?.name || row.by} recorded ${row.title}  (${row.session.title || row.session.id} via ${row.machine})`);
  console.log("\nStart a project from them: trantor intake start <name> · or file them: trantor intake file <project>");
}

function print(output, listing) {
  if (json) return console.log(JSON.stringify(output));
  if (listing) return printList(output.tickets);
  if (output.started) console.log(`✓ ${output.project} started at ${output.dir} (genesis card #${output.genesis_card})`);
  for (const ticket of output.tickets) console.log(`✓ intake #${ticket.intake_id} → ${output.project} card #${ticket.card}${ticket.needs_approval ? ` (waiting for approval: trantor capture approve ${ticket.card})` : ""}`);
  for (const error of output.errors) console.error(`! ${error}`);
}

let output;
let listing = false;
try {
  parseArgs();
  const [command, target] = positional;
  if (!["list", "start", "file"].includes(command) || (command === "list") !== (target === undefined) || positional.length > 2) throw new Error(USAGE);
  const hub = intakeHub();
  const { request, sender } = await hubClient(hub, () => resolveOwnerIdentity(hub));
  if (command === "list") {
    output = { tickets: (await request(args.includes("--all") ? "/intake?all=1" : "/intake")).tickets };
    listing = true;
  } else {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(target)) throw new Error(`Invalid project name "${target}"`);
    output = await decide(request, sender, target, command === "start");
    process.exitCode = output.code;
  }
} catch (error) {
  output = { code: 1, tickets: [], errors: [error.message] };
  process.exitCode = 1;
}
print(output, listing);
