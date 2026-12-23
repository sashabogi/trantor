#!/usr/bin/env node
// trantor carry (#17754): save a project's unfinished work to a private remote, and restore it elsewhere.
import { carryBackups, carryProjects, carryStatus, hasCheckout, restoreCarry, saveCarry, recoverCarry } from "../lib/carry.mjs";
import { resolveProject } from "../lib/project.mjs";

const USAGE = "usage: trantor carry save [<project> | --all] [--card N] | restore [<project>] [--from <machine>] [--quiet] | backups [<project>] [--restore <id> | --remove <id>] | recover [<project>] | status [<project>]  [--json]";
const MODE_LIMIT = "Git restores executable bits only; modes 600 and 444 may become 644.";
const LIMITS = "Over 5,000 untracked files or 200 MB: all untracked files stay here; a root-level omission is listed as '.'.\n"
  + "Unreadable folders can stop carry. Password detection is conservative and may hold ordinary strings; TypeScript and Ruby literals may be missed.\n"
  + "A partial clone can receive work but must fetch full history before saving. Fresh copies may contain encoded filter text.\n"
  + "A Git process forced to start after recovery begins can still write files. Native cloud folders, live SSH/LFS and power loss are unverified.";
if (process.argv.includes("--help")) { console.log(USAGE + "\n" + MODE_LIMIT + "\n" + LIMITS); process.exit(0); }
const stop = message => { console.error(message); process.exit(2); };

const [action, ...rest] = process.argv.slice(2);
const options = { json: false, quiet: false, all: false, id: "", remove: "", from: "", cards: [], names: [] };
for (let i = 0; i < rest.length; i++) {
  const arg = rest[i];
  if (arg === "--quiet") options.quiet = true;
  else if (arg === "--json") options.json = true;
  else if (arg === "--all") options.all = true;
  else if (arg === "--restore" && action === "backups") options.id = rest[++i] || stop(USAGE);
  else if (arg === "--remove" && action === "backups") options.remove = rest[++i] || stop(USAGE);
  else if (arg === "--from") options.from = rest[++i] ?? stop(USAGE);
  else if (arg === "--card") {
    const card = Number(rest[++i]);
    if (!Number.isSafeInteger(card) || card < 1) stop(USAGE);
    options.cards.push(card);
  } else if (arg.startsWith("-")) stop(`trantor carry: unknown flag '${arg}'\n${USAGE}`);
  else options.names.push(arg);
}
if (options.id && options.remove) stop(USAGE);
if (!["save", "restore", "backups", "status", "recover"].includes(action) || options.names.length > 1 || (options.all && (action !== "save" || options.names.length))) stop(USAGE);

// File and branch names can come from another machine: no control characters reach the terminal.
const clean = text => String(text).replace(/[\x00-\x1f\x7f-\x9f]/g, char => (char === "\n" ? "\\n" : "?"));
const when = time => time ? new Date(time).toLocaleString() : "never";

function print(row) {
  console.log(`${row.project}: ${clean(row.message)}`);
  if (action === "status") {
    console.log(`  last saved: ${when(row.savedAt)}${row.remote ? ` to ${row.remote}` : ""}`);
    for (const other of row.others ?? []) console.log(`  ${other.machine}: ${other.restorable ? `saved ${when(other.savedAt)} on ${clean(other.branch ?? "a detached commit")}` : clean(other.problem)}`);
    return;
  }
  for (const entry of row.backups ?? []) console.log(`  ${when(entry.time)}  ${clean(entry.dir)}  ${entry.bytes ?? "?"} bytes  ${entry.problem ?? entry.command}`);
  for (const line of row.decisions ?? []) console.log(`  needs you: ${clean(line)}`);
  for (const line of row.notes ?? []) console.log(`  note: ${clean(line)}`);
  for (const entry of row.held ?? []) console.log(`  stays on the saving machine: ${entry.commits ? `${entry.commits} commit(s) on ` : ""}${clean(entry.branch)}, because of ${clean(entry.path)}: ${clean(entry.reason)}`);
  for (const entry of (row.skipped ?? []).slice(0, 20)) console.log(`  not carried: ${clean(entry.path)}, ${clean(entry.reason)}`);
  if (row.skipped?.length > 20) console.log(`  not carried: ${row.skipped.length - 20} more (use --json for the full list)`);
}

const named = options.names[0] ?? resolveProject();
const projects = options.all ? carryProjects().filter(name => hasCheckout(name)) : action === "status" && !options.names.length ? carryProjects() : [named];
const results = [];
for (const project of projects) {
  const row = action === "save" ? await saveCarry({ project, cards: options.cards })
    : action === "backups" ? await carryBackups({ project, id: options.id, remove: options.remove })
    : action === "recover" ? await recoverCarry({ project })
    : action === "restore" ? await restoreCarry({ project, from: options.from, quiet: options.quiet }) : await carryStatus({ project });
  results.push(row);
  if (!options.json) print(row);
}
if (options.json) console.log(JSON.stringify({ action, projects: results }));
else if (!results.length) console.log("no projects to carry yet");
// 1 means something failed, 3 means the work is safe but a person has to choose.
process.exitCode = results.some(row => row.status === "error") ? 1
  : results.some(row => ["decision", "fresh"].includes(row.status)) ? 3
  : results.some(row => row.status === "skipped") ? 4
  : ["restore", "recover"].includes(action) && results.some(row => !["restored", "already"].includes(row.status)) ? 3 : 0;
