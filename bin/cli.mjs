#!/usr/bin/env node
// trantor — the command. Thin dispatcher over the toolkit so a global npm install
// gives you everything:  trantor setup | doctor | connect | profile | advise | up | down | hub | ui
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { readFileSync, readdirSync, existsSync } from "node:fs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const [, , cmd, ...args] = process.argv;

const WRITERS = {
  setup: "trantor setup",
  uninstall: "trantor uninstall [--yes] [--purge-data]",
  doctor: "trantor doctor [--json] [--setup | --files | --fix <id|needed> | --allow <id> | --undo <id>] [--value ask|auto] (bare --fix keeps the herdr signing repair)",
  canary: "trantor canary [--json] [--daily] [--features <name…>] | check | attach <path…> | brief | install | uninstall | plist",
  sim: "trantor sim <boot|install|launch|screen|tap|swipe|type|shutdown> [options]",
  connect: "trantor connect [--dry-run]",
  config: "trantor config get <key> | set <key> <value> | unset <key> | list | deny list|add|remove | probes <project> [--json]",
  profile: "trantor profile [show] | set <provider=plan…>",
  provider: "trantor provider <status|login|verify|add|remove> [options]",
  relay: "trantor relay [run|install|status|uninstall] [--json]",
  secrets: "trantor secrets <list|set|remove|migrate> [--json] [--dry-run]",
  keys: "trantor keys <status|migrate|prune> [--json] [--dry-run] [--include-tests] [--apply] [--idle-days N]",
  machine: "trantor machine <self|check|invite|setup|test|add|list|remove> [options] | keeper [off|advise|on] — the hub's machine keeper | heartbeat install [--project <name>] | heartbeat status | heartbeat uninstall",
  history: "trantor history list|show|search|forget --project <name> [--chat <id>] [--query <words>] [--around <turn>] [--limit n] [--before cursor] [--exclude-seats] --json",
  memory: "trantor memory check [--project <dir>] [--json] [--strict] | pin <note> | --all [--dry-run]",
  advise: "trantor advise [--demo] [--json] [--card N] [--snapshot ID] [--policy V]",
  dispatch: "trantor dispatch --decision <id> [--card N] [--json] | status <attemptId> | preflight [--snapshot ID]",
  up: "trantor up [--task K] [--difficulty D] [--as NAME] [--machine NAME] [--job NAME] [--json] [--dry-run] <agent…>",
  open: "trantor open [<project>] [--json]",
  herdr: "trantor herdr <install|remove|status>",
  autonomy: "trantor autonomy [show] | get <dial> | set <dial> <value> [--project P | --global] | checks [on|off] [--project P]",
  "agent-settings": "trantor agent-settings <status|set-enabled|set-default> [args] [--json]",
  adopt: "trantor adopt [<project>] [--session <id>]",
  integrate: "trantor integrate [--dry-run]",
  review: "trantor review publish [--json]",
  harvest: "trantor harvest <seat-sha> <main-sha> [--card N] [--seat <agent>] [--project P] [--no-note]",
  sync: "trantor sync [<seat>] [--project P] [--dry-run] [--no-fetch]",
  live: "trantor live start|step|progress|log|add|note|cost|done|stop|show|mark|build|move-file [--id ID] [--group G] [--version-of E] [--made T] [--changed T] [--format tall|wide] [--part] [--has ID]... [--to ID] [--quiet-after MINUTES] [--quiet]",
  unmerged: "trantor unmerged [--project P] [--json]",
  carry: "trantor carry save [<project> | --all] [--card N] | restore [<project>] [--from <machine>] [--quiet] | backups [<project>] [--restore <id> | --remove <id>] | recover [<project>] | status [<project>]  [--json]",
  release: "trantor release",
  down: "trantor down [<agent>…] [--all] [--yes] [--fleet] [--json]",
  swap: "trantor swap <old> <new[:provider[/model]]> [--task K] [--difficulty D] [--provider P] [--model M] [--json]",
  prune: "trantor prune [--json]",
  restore: "trantor restore [--dry-run] [--json] | enable|disable <project>",
  hub: "trantor hub [--smoke] | list | set <project> <url> | unset <project> | timeouts [--since 1h]",
  project: "trantor project [<id>] [--force] | remove <name> [--yes] | permissions <name> [ask|bypass]",
  gate: "trantor gate go|nogo <id>",
  backfill: "trantor backfill [--since <date>] [--project P] [--dry-run]",
  sweep: "trantor sweep [--yes] [--older 30m] [--all-projects]",
  reconcile: "trantor reconcile [--yes] [--older 2h] [--difficulty medium]",
  "init-hooks": "trantor init-hooks [--since <date>] [--uninstall]",
  new: "trantor new <name> [--from <git-url>] [--brief <file>] [--dir <parent>] [--adopt] [--start <kickoff file>] [--permissions ask|bypass] [--json]\n  --start: new projects only. Starts its orchestrator in Trantor with the file as first prompt. The kickoff may name input files (absolute paths) for that orchestrator to copy, so no second start is needed. From an agent shell it always asks before acting.",
  recost: "trantor recost [--dry-run] [--json]",
  "capture-handoff": "trantor capture-handoff <project> <bundle-path> --json | --unassigned <bundle-path> --json | --status <bundle-path> [<bundle-path> ...] --json | (--ask | --reply) <bundle-path> <ticket-id> --text-file <path> --by <name> --key <uuid> --json | --list --json | --version --json",
  card: "trantor card live <id> --where <place> --sha <7-64 hex> [--note <text>]",
  capture: "trantor capture approve <card> [--project <name>] [--json]",
  intake: "trantor intake list [--all] [--json] | start <name> [--permissions ask|bypass] [--dir <parent>] [--brief <file>] [--only <ids>] [--json] | file <project> [--only <ids>] [--json]",
  handoff: "trantor handoff [--baton] [--latest] [--force] [--write-only] [--reason <text>] | show <id>",
  claim: "trantor claim [--agent codex|kimi] [--session <id>] [--transcript <path>] [--recap] [--json]",
  switch: "trantor switch <project> --agent claude|codex [--model <id>]",
  takeover: "trantor takeover [--force] [--session <id>] [--dry-run] [--json]",
  drill: "trantor drill [--keep | --mac]",
  summarize: "trantor summarize [--project P] [--limit N] [--all] [--dry] [--quiet]",
  policy: "trantor policy show | set <project> <1-4> | capture <project> ask|auto | link <a> <b> --reason <why> | unlink <a> <b> | check <a> <b>",
  proposals: "trantor proposals [--all] | approve|deny|revoke <id> [--note <text>] [--hub <url>]",
  telemetry: "trantor telemetry ship [--all]",
  orchestrate: "trantor orchestrate up [--every 10m] [--agent claude] [--hub <url>] | down | status",
  app: "trantor app [status|install|update|screenshot|window|navigate|click|read|type|key] [options]",
  patrol: "trantor patrol [--json] [--reap]",
  disk: "trantor disk [--dry-run] [--clean] [--json] [--hourly|--daily|--weekly] | install",
  retire: "trantor retire [--hours N] [--yes] [--auto] [--quiet] [--json] [--keep <names>]",
  identity: "trantor identity <show|rotate> [name] [--replace] [--force]",
  invite: "trantor invite --name <name> --scope <project>:<role> [--replace]",
  pair: "trantor pair [--role owner] [--sim] [--tailnet] [--json]",
  enroll: "trantor enroll <token> [--name <name>]",
  "enroll-service": "trantor enroll-service install --group <group> --projects <a,b> [--seats <name,name>] | status | uninstall",
  map: "trantor map make|update|show [--project P] [--with codex|claude|kimi] [--json] [--yes] [--background]",
  duty: "trantor duty up [--hub <url>] [--agent claude] [--model M] [--window] | down | status",
  state: "trantor state <show|validate|reset|gc> [args] [--project P] [--json] [--force] [--apply] [--older 14d]",
  helper: "trantor helper run [--project P] [--label L] [--cwd DIR] -- <command…> | list | stop <pane>",
  rent: "trantor rent run [--provider runpod|vast] [--private|--any-host] --project <p> --card <n> --gpu \"RTX 5090\" --max 55m [--send <path>]... [--get <path>]... [--image <name>] [--disk <GB>] -- <command> | list [--project <p>] | stop <id>|--all [--project <p>] | limit <project> [<dollars a day>] [--hour <dollars>] [--credits <a day>] [--note <the operator's yes>] | providers [<name>] [--json] | balance higgsfield|colab <amount> | open --provider higgsfield --project <p> --card <n> --gpu L40S --max 30m | close <id> [--project <p>]",
  run: "trantor run [--machine <id>|here] [--get <path>]... [--timeout 30m] [--env NAME]... [--json] -- <command> [args]",
  "term-run": "trantor term-run [--timeout N] -- <command…>",
  seats: "trantor seats [status|add|remove|adopt|up|login] [--agent=NAME] [--yes] [--dry-run] [--force] [--now]",
  "seat-record": "trantor seat-record [--project P] [--reset <seat>] [--json]",
  balances: "trantor balances [--json] [--no-push] [--require-push] | up [--project <name>] [--duty <session> --hub <url>] | down | status | run | once",
};
const command = { providers: "provider", proposal: "proposals", seat: "seats", balance: "balances", credits: "balances" }[cmd] || cmd;
const usage = WRITERS[command];
if (usage) {
  const separator = args.indexOf("--");
  const optionArgs = separator < 0 ? args : args.slice(0, separator);
  if (optionArgs.some(arg => arg === "-h" || arg === "--help")) {
    console.log(`usage: ${usage}`);
    process.exit(0);
  }
  const flags = { integrate: ["--dry-run"], release: [], carry: ["--quiet", "--json", "--all", "--card", "--from", "--restore", "--remove"] }[command];
  const unknown = flags && optionArgs.find(arg => /^--?[A-Za-z]/.test(arg) && !flags.includes(arg));
  if (unknown) {
    console.error(`trantor ${cmd}: unknown flag '${unknown}'\nusage: ${usage}`);
    process.exit(2);
  }
}

const run = (file, runner = process.execPath) => {
  const child = spawn(runner, [join(ROOT, file), ...args], { stdio: "inherit", cwd: process.cwd() });
  child.on("exit", (c) => process.exit(c ?? 0));
};
const runCrew = () => {
  spawn(process.execPath, [join(ROOT, "bin/crew.mjs"), cmd, ...args], { stdio: "inherit", cwd: process.cwd() })
    .on("exit", c => process.exit(c ?? 0));
};

// A key rotation the last run did not finish, before anything signs with the key it ended.
try {
  if (!(cmd === "doctor" && (args.includes("--setup") || args.includes("--files"))) && readdirSync(join(process.env.AGENT_BUS_DIR || join(homedir(), ".agent-bus"), "keys")).some(file => file.endsWith(".json.next"))) {
    const { finishRotations } = await import(join(ROOT, "lib/key-rotation.mjs"));
    for (const name of await finishRotations()) console.error(`trantor: finished the key rotation of ${name}`);
  }
} catch {}

switch (cmd) {
  case "uninstall": run("bin/uninstall.mjs"); break;
  case "setup":   run("deploy/setup.sh", "/bin/bash"); break;
  case "doctor":  run("bin/doctor.mjs"); break;
  case "canary":  run("bin/canary.mjs"); break;
  case "sim":     run("bin/sim.mjs"); break;
  case "connect": run("bin/connect.mjs"); break;
  case "history": run("bin/history.mjs"); break;
  case "config": run("bin/config.mjs"); break;
  case "profile": run("bin/profile.mjs"); break;
  case "provider": case "providers": run("bin/provider.mjs"); break;
  case "relay": run("bin/relay.mjs"); break;
  case "secrets": run("bin/secrets.mjs"); break;
  case "keys":    run("bin/keys.mjs"); break;
  case "models": run("bin/models.mjs"); break;
  case "extensions": run("bin/extensions.mjs"); break;
  case "machine": run("bin/machine.mjs"); break;
  case "memory": run("bin/memory.mjs"); break;
  case "advise":  run("bin/advise.mjs"); break;
  case "dispatch": run("bin/dispatch.mjs"); break;
  case "verify":  run("bin/crew-verify.mjs"); break;
  case "up":      runCrew(); break;
  case "open":    runCrew(); break;
  case "herdr":   spawn(process.execPath, [join(ROOT, "bin/herdr-agent.mjs"), ...args], { stdio: "inherit", cwd: process.cwd() }).on("exit", c => process.exit(c ?? 0)); break;
  case "autonomy": spawn(process.execPath, [join(ROOT, "bin/autonomy.mjs"), ...args], { stdio: "inherit", cwd: process.cwd() }).on("exit", c => process.exit(c ?? 0)); break;
  case "agent-settings": run("bin/agent-settings.mjs"); break;
  case "adopt":   spawn(process.execPath, [join(ROOT, "bin/adopt.mjs"), ...args], { stdio: "inherit", cwd: process.cwd() }).on("exit", c => process.exit(c ?? 0)); break;
  case "integrate": spawn(process.execPath, [join(ROOT, "bin/integrate.mjs"), ...args], { stdio: "inherit", cwd: process.cwd() }).on("exit", c => process.exit(c ?? 0)); break;
  case "review": spawn(process.execPath, [join(ROOT, "bin/review.mjs"), ...args], { stdio: "inherit", cwd: process.cwd() }).on("exit", c => process.exit(c ?? 0)); break;
  case "attribution": run("bin/attribution.mjs"); break;
  case "harvest": run("bin/harvest.mjs"); break;
  case "sync": run("bin/sync.mjs"); break;
  case "live": run("bin/live.mjs"); break;
  case "map": run("bin/map.mjs"); break;
  case "unmerged": run("bin/unmerged.mjs"); break;
  case "carry": run("bin/carry.mjs"); break;
  case "down":    runCrew(); break;
  case "swap":    runCrew(); break;
  case "prune":   runCrew(); break;
  case "restore": runCrew(); break;
  case "hub": {
    const sub = args[0];
    if (sub === "timeouts") { args.splice(0, 1); run("bin/hub-timeouts.mjs", process.execPath); break; }
    // Per-project hub routing (TDD §12.1): a project lives on exactly ONE hub; codependent
    // projects MUST share one. The mapping lives in ~/.agent-bus/config.json `hubs`.
    if (sub === "list" || sub === "set" || sub === "unset") {
      const { readConfig, setProjectHub, unsetProjectHub, resolveProject, resolveHub, DEFAULT_HUB_URL } = await import(join(ROOT, "lib/project.mjs"));
      if (sub === "list") {
        const cfg = readConfig();
        const here = resolveProject();
        console.log(`global default: ${cfg.url || DEFAULT_HUB_URL}${cfg.url ? "" : " (built-in)"}`);
        // SAFETY: cfg.hubs is the config.json hubs map decoded by JSON.parse; the check separates
        // "a pin map" (any object, even field-less) from primitives/null (no pins to list).
        // oxlint-disable-next-line anti-slop/no-runtime-typeof
        const hubs = cfg.hubs && typeof cfg.hubs === "object" ? Object.entries(cfg.hubs) : [];
        if (!hubs.length) console.log("no per-project pins — every project uses the global default");
        for (const [p, u] of hubs) console.log(`${p === here ? "*" : " "} ${p} → ${u}`);
        console.log(`effective hub for this project (${here}): ${resolveHub(here)}`);
      } else if (sub === "set") {
        const [, project, url] = args;
        if (!project || !url) { console.error("usage: trantor hub set <project> <url>"); process.exit(1); }
        try { setProjectHub(project, url); }
        catch (e) { console.error(`error: ${e.message}`); process.exit(1); }
        console.log(`${project} → ${String(url).replace(/\/+$/, "")} (pinned in ~/.agent-bus/config.json)`);
      } else {
        const project = args[1];
        if (!project) { console.error("usage: trantor hub unset <project>"); process.exit(1); }
        const had = unsetProjectHub(project);
        console.log(had ? `${project} unpinned — falls back to the global default` : `${project} had no per-project pin`);
      }
      break;
    }
    // Local throwaway: the hub's default is RELAY_AUTH=enforce (#11368), but a foreground
    // `trantor hub` on loopback is a dev convenience — keep it usable (warn) unless the
    // operator asked for a mode explicitly.
    if (!process.env.RELAY_AUTH) process.env.RELAY_AUTH = "warn";
    run("hub.mjs"); break;
  }
  case "project": {
    if (args[0] === "remove") {
      const { removeProject } = await import(join(ROOT, "lib/project-remove.mjs"));
      try { await removeProject(args.slice(1)); }
      catch (error) { console.error(`refused: ${error.message}`); process.exitCode = 1; }
      break;
    }
    // #14563: the per-project permission mode — the same harness dial `trantor new` asks about
    // and `trantor open` launches with. Words are the user's (ask|bypass), storage is the
    // autonomy dial (prompt|bypass).
    if (args[0] === "permissions") {
      const { resolveAutonomy, setAutonomy } = await import(join(ROOT, "lib/autonomy.mjs"));
      const project = args[1];
      const value = args[2];
      const describe = (harness) => (harness === "bypass" ? "act without asking" : "ask before acting");
      if (!project) { console.error("usage: trantor project permissions <name> [ask|bypass]"); process.exit(1); }
      if (value === undefined) {
        console.log(`${project}: agents ${describe(resolveAutonomy(project).harness)}`);
        break;
      }
      if (value !== "ask" && value !== "bypass") { console.error(`value must be ask or bypass (got "${value}")`); process.exit(1); }
      setAutonomy(project, { harness: value === "bypass" ? "bypass" : "prompt" });
      console.log(`${project}: agents ${describe(value)}`);
      break;
    }
    // The checkout's identity (#6724): show where this project's name comes from, or record an id
    // in .trantor/project.json so a directory rename cannot orphan the pin, board and sessions.
    const { resolveProjectInfo, resolveHubInfo, gitRoot, readProjectId, writeProjectId, isProjectId, PROJECT_MARKER } = await import(join(ROOT, "lib/project.mjs"));
    const { basename } = await import("node:path");
    const id = args.find(a => !a.startsWith("--"));
    const root = gitRoot(process.cwd()) || process.cwd();
    const label = basename(root);
    if (!id) {
      const { project, via } = resolveProjectInfo(process.cwd());
      const hub = resolveHubInfo(project);
      const marked = readProjectId(root);
      console.log(`project:   ${project}  (via ${via})`);
      console.log(`directory: ${label}${marked && marked !== label ? "  (a label — the id is recorded in the checkout)" : ""}`);
      console.log(`marker:    ${marked ? `${PROJECT_MARKER} → ${marked}` : `none — trantor project ${project} records one, so a rename cannot orphan the identity`}`);
      console.log(`hub:       ${hub.url}  (via ${hub.via})`);
      break;
    }
    if (!isProjectId(id)) { console.error(`error: "${id}" is not a project id (letters, digits, . _ - ; 80 max)`); process.exit(1); }
    const current = readProjectId(root);
    if (current && current !== id && !args.includes("--force")) {
      console.error(`refused: ${root} is recorded as "${current}" — pass --force to re-claim it as "${id}" (the old name's board, pin and session rows will NOT follow)`);
      process.exit(1);
    }
    const p = writeProjectId(root, id, "trantor project");
    console.log(`${id} recorded in ${p}${current === id ? " (unchanged)" : ""} — commit it so worktrees and clones carry the identity`);
    break;
  }
  case "catchup": run("bin/catchup.mjs"); break;
  case "agents":  run("bin/agents.mjs"); break;
  case "gate":    run("bin/gate.mjs"); break;
  case "gates":   run("bin/gates.mjs"); break;
  case "backfill": run("bin/git-backfill.mjs"); break;
  case "sweep": run("bin/sweep.mjs"); break;
  case "reconcile": run("bin/reconcile.mjs"); break;
  case "init-hooks": run("bin/init-hooks.mjs"); break;
  case "new": run("bin/new.mjs"); break;
  case "genesis-kickoff": run("bin/genesis-kickoff.mjs"); break;
  case "balances": case "balance": case "credits": {
    if (["up", "down", "status", "run", "once", "install", "uninstall"].includes(args[0])) {
      if (args[0] === "install") args[0] = "up";
      else if (args[0] === "uninstall") args[0] = "down";
      run("bin/balances-agent.mjs");
    } else {
      run("bin/balances.mjs");
    }
    break;
  }
  case "capacity": run("bin/capacity.mjs"); break;
  case "recost": run("bin/recost.mjs"); break;
  case "capture-handoff": run("bin/capture-handoff.mjs"); break;
  case "intake": run("bin/intake.mjs"); break;
  case "card": run("bin/card.mjs"); break;
  case "capture": run("bin/capture.mjs"); break;
  case "handoff": run("bin/baton.mjs"); break;
  case "takeover": run("bin/takeover.mjs"); break;
  case "claim": run("bin/claim.mjs"); break;
  case "switch": run("bin/switch.mjs"); break;
  case "drill": run("bin/drill-surface.mjs"); break;
  case "summarize": run("bin/summarize.mjs"); break;
  case "policy": run("bin/policy.mjs"); break;
  case "proposals": case "proposal": run("bin/proposals.mjs"); break;
  case "inbox": run("bin/inbox.mjs"); break;
  case "duty": {
    const { runDuty } = await import("./wake-nudge.mjs");
    process.exitCode = await runDuty(args);
    break;
  }
  case "state": run("bin/state.mjs"); break;
  case "helper": run("bin/helper.mjs"); break;
  // In this process, so a signal for the command reaches the code that ends the job.
  case "run": await (await import(join(ROOT, "bin/run.mjs"))).main(args); break;
  case "rent": await (await import(join(ROOT, "bin/rent.mjs"))).main(args); break;
  case "term-run": run("bin/term-run.mjs"); break;
  case "seats": case "seat": run("bin/seats.mjs"); break;
  case "seat-why": case "why": run("bin/seat-why.mjs"); break;
  case "seat-record": run("bin/seat-record.mjs"); break;
  case "fitness": run("bin/fitness.mjs"); break;
  case "telemetry": {
    // #14067: `trantor telemetry ship` is how existing history reaches the hub — this seat's log,
    // or every *.jsonl in the logs folder with --all. Always from the start of the file: a re-run
    // must come back as duplicates, not as silence.
    if (args[0] !== "ship") { console.error("usage: trantor telemetry ship [--all]"); process.exit(1); }
    const { shipTurnRows, seatForTelemetryFile, telemetryDir, telemetryFiles, telemetryFileFor } = await import(join(ROOT, "lib/telemetry-ship.mjs"));
    const { sessionContext } = await import(join(ROOT, "hooks/lib/api.mjs"));
    // History rows carry no machine: stamp this machine's label, as the runner does for new rows.
    const { machineLabel } = await import(join(ROOT, "lib/machine-label.mjs"));
    const { homedir } = await import("node:os");
    let machineConfig = {};
    try { machineConfig = JSON.parse(readFileSync(join(process.env.AGENT_BUS_DIR || process.env.RELAY_DATA_DIR || join(homedir(), ".agent-bus"), "config.json"), "utf8")); } catch {}
    const machine = machineLabel(machineConfig);
    const report = (label, r) => {
      if (r.ok) console.log(`${label}: stored ${r.stored} · duplicates ${r.duplicates} · dropped ${r.dropped}`);
      else console.error(`${label}: FAILED — ${r.error}`);
      return r.ok ? 0 : 1;
    };
    if (args.includes("--all")) {
      const dir = telemetryDir();
      const files = telemetryFiles();
      if (!files.length) { console.log(`no telemetry logs in ${dir}`); break; }
      let failed = 0;
      for (const name of files) {
        const seat = seatForTelemetryFile(join(dir, name));
        if (!seat) { console.log(`${name}: no seat rows — skipped`); continue; }
        failed += report(`${seat.persona}-${seat.project}`, await shipTurnRows({ ...seat, fromStart: true, machine }));
      }
      process.exitCode = failed ? 1 : 0;
      break;
    }
    const { session, project } = sessionContext();
    const persona = (session.split(":")[0] || session);
    const file = telemetryFileFor(persona, project);
    if (!existsSync(file)) { console.error(`no telemetry log for ${persona}-${project} at ${file}`); process.exit(1); }
    const seat = seatForTelemetryFile(file) || { persona, project };
    process.exitCode = report(`${seat.persona}-${seat.project}`, await shipTurnRows({ ...seat, fromStart: true, machine }));
    break;
  }
  case "orchestrate": run("bin/orchestrate.mjs"); break;
  case "app": run("bin/app.mjs"); break;
  case "patrol": run("bin/patrol.mjs"); break;
  case "disk": run("bin/disk.mjs"); break;
  case "retire": run("bin/retire.mjs"); break;
  case "identity": {
    const { load, publicView } = await import(join(ROOT, "lib/identity.mjs"));
    const sub = args[0], name = args[1] || "human";
    if (sub === "show") {
      const id = load(name);
      if (!id) { console.error(`No identity found for "${name}".`); process.exit(1); }
      console.log(JSON.stringify(publicView(id), null, 2));
    } else if (sub === "rotate") {
      const { rotateKey } = await import(join(ROOT, "lib/key-rotation.mjs"));
      const { resolveHubInfo } = await import(join(ROOT, "lib/project.mjs"));
      const rotated = await rotateKey(name, resolveHubInfo().url, { replace: args.includes("--replace"), force: args.includes("--force") });
      if (!rotated.ok) {
        console.error(`Not rotated: ${rotated.reason}.`);
        process.exit(1);
      }
      console.log(JSON.stringify({ name: String(name), pubkey: rotated.pubkey, rotated: true }, null, 2));
    } else {
      console.error("usage: trantor identity <show|rotate> [name] [--replace] [--force]");
      process.exit(1);
    }
    break;
  }
  case "invite": {
    const { resolveOwnerIdentity, signRequest } = await import(join(ROOT, "lib/identity.mjs"));
    const nameIdx = args.indexOf("--name"), scopeIdx = args.indexOf("--scope");
    const name = nameIdx >= 0 ? args[nameIdx + 1] : "";
    const scopeRaw = scopeIdx >= 0 ? (args[scopeIdx + 1] || "") : "";
    if (!name || !scopeRaw) { console.error("usage: trantor invite --name <name> --scope <project>:<role> [--replace]"); process.exit(1); }
    const [project, role = "write"] = scopeRaw.split(":");
    const { resolveHubInfo } = await import(join(ROOT, "lib/project.mjs"));
    const hub = resolveHubInfo().url;
    const id = await resolveOwnerIdentity(hub);
    const payload = { scopes: [{ project, role }], ttlSec: 86400, name, replace: args.includes("--replace") };
    const body = JSON.stringify(payload);
    const sig = signRequest(id, { method: "POST", path: "/invite", body });
    const r = await fetch(`${hub}/invite`, { method: "POST", headers: { "content-type": "application/json", ...sig }, body });
    const j = await r.json();
    if (r.ok) console.log(`Invite token: ${j.token}\nShare this with the new member: trantor enroll ${j.token} --name ${name}`);
    else console.error(`Invite failed: ${j.error || r.statusText}`);
    break;
  }
  case "pair":    run("bin/pair.mjs"); break;
  case "enroll-service": run("bin/enroll-service.mjs"); break;
  case "enroll": {
    const token = args[0];
    if (!token) { console.error("usage: trantor enroll <token> [--name <name>]"); process.exit(1); }
    const nameAt = args.indexOf("--name");
    const name = (nameAt >= 0 && args[nameAt + 1]) || "human";
    let hub = "http://127.0.0.1:4477";
    try { hub = JSON.parse(readFileSync(join(process.env.HOME || "", ".agent-bus", "config.json"), "utf8")).url || hub; } catch {}
    const { loadOrCreate, signRequest } = await import(join(ROOT, "lib/identity.mjs"));
    const kind = name.startsWith("wake:") ? "agent" : "human";
    const id = loadOrCreate(name, kind);
    const payload = { token, name, pubkey: id.pubkey, kind };
    const body = JSON.stringify(payload);
    const sig = signRequest(id, { method: "POST", path: "/enroll", body });
    const r = await fetch(`${hub}/enroll`, { method: "POST", headers: { "content-type": "application/json", ...sig }, body });
    const j = await r.json();
    if (r.ok) console.log(`Enrolled! Pubkey: ${id.pubkey.slice(0, 16)}…`);
    else console.error(`Enrollment failed: ${j.error || r.statusText}`);
    break;
  }
  case "ui": {
    if (process.platform === "darwin" && existsSync("/Applications/Trantor.app")) {
      spawn("open", ["-a", "Trantor"], { stdio: "ignore", detached: true }).unref();
      console.log("dashboard → Trantor.app");
    } else {
      console.log("The dashboard is the Trantor desktop app. Install it with: trantor app install");
    }
    break;
  }
  case "version": case "-v": case "--version":
    console.log(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version); break;
  default:
    console.log(`trantor — the hub-world for AI agent crews

  trantor setup       one-shot install: hub as an always-on service + config + CLI wiring + doctor
  trantor doctor      where do I stand? hub/plugin/CLIs/auth/keys/profile, with copy-paste fixes (--fix: also re-signs herdr so Screen Recording survives its updates)
  trantor sim         drive the owned iOS Simulator through AXe: boot|install|launch|screen|tap|swipe|type|shutdown
  trantor connect     (re)wire every installed AI CLI to the bus
  trantor history     list, read and search past project chats; forget saved history
  trantor config      machine settings: get · set · unset · list; private deny list; handoff probes [--json]
  trantor profile     declare your plans:  trantor profile set claude=max codex=plus deepseek=api
  trantor provider    bring ANY model (BYOM): list · status [--json] · verify <name> --key … · add <name> --key … · remove <name>
  trantor relay       opt-in headless phone relay: run · install · status · uninstall (requires config relay.crew:true)
  trantor secrets     provider keys in the OS keychain: list · set <NAME> (stdin) · remove <NAME> · migrate [--dry-run]
  trantor keys        identity keys in the OS keychain: status · migrate [--dry-run] · prune [--apply] [--idle-days N]
  trantor models      browse live models behind each seat + the router's pick per difficulty
  trantor rent        a rented graphics card by the minute, within the project's daily money limit: rent run | list | stop | limit | providers
  trantor run         a heavy job on the default machine, or here with the reason: run [--get <path>] -- <command> (test suites, builds, headless browsers)
  trantor helper      run a visible helper pane | list --project <name> | stop <pane>
  trantor up …        spawn a crew here:   trantor up codex kimi deepseek:deepseek glm:zai-coding-plan (--machine M --job NAME: one seat there, a canned first turn)
  trantor open        host THIS session as the project's orchestrator pane (trantor down spares it)
  trantor herdr       install|remove|status the login agent that keeps panes alive across a reboot
  trantor autonomy    how much Trantor may do unasked: seats, your harness, commit/push/deploy, directAgents
  trantor adopt       take over a session already running in a Terminal, then open it here
  trantor takeover    the whole move in one command: idle-gate the Terminal session, end it gracefully, adopt, open in the pane — [--force] [--session <id>] [--dry-run]
  trantor switch      change the orchestrator agent with handoff, recap confirmation and rollback
  trantor claim       claim the pending handoff and print successor context; --recap verifies transcript evidence
  trantor integrate   collect the crew's work, merge it, verify it, push it (--dry-run to rehearse)
  trantor review publish   publish each seat's diff to the hub for per-hunk review (Mixed mode)
  trantor harvest     receipt for a seat commit you landed on main by hand: harvest <seat-sha> <main-sha> [--card N]
  trantor sync        realign a seat branch with main from the receipts: sync [<seat>] [--dry-run] — refuses and names unharvested commits
  trantor unmerged    report and print finished commits on seat branches that are not on main yet [--project P] [--json]
  trantor carry       keep unfinished work safe across machines: save [<project> | --all] | restore [<project>] [--from <machine>] [--quiet] | backups [<project>] [--restore <id> | --remove <id>] | recover [<project>] | status, [--json]
  trantor down        tear the crew down (kills processes, closes windows, no dialogs)
  trantor prune       drop dead crew-window tracking rows (ghost workspaces/panes) without spawning anything
  trantor restore     after a reboot, reopen only the orchestrators you opted in: restore [--dry-run] · restore enable|disable <project>
  trantor ui          open the live dashboard (board + flow views)
  trantor enroll-service   lets crew seats run in a Linux account without an owner key: install --group <group> --projects <a,b> | status | uninstall
  trantor pair        pair a phone: mint a trantor://enroll link for the companion app — [--role owner] [--sim] [--json]
  trantor app         the DESKTOP app: status | install | update | screenshot — install releases or capture the app window
  trantor catchup     "where are we?" — the continuous board + git, with a synthesized brief
  trantor agents      what this session's sub-agents did (task · returned? · files written · survived on disk) — [<sessionId>] [--json]
  trantor gate go|nogo <id>   decide a conflicting file edit
  trantor gates       verification gates: "must verify before shipping" claims that survive handoffs — [--all] [--json]
  trantor backfill    card past GIT work onto the board (solo commits that were never carded) — [--since "14 days ago"] [--dry-run]
  trantor init-hooks  install a git post-commit hook so EVERY commit auto-cards on the board (reliable solo-work backstop) — [--uninstall]
  trantor new         project genesis: new <name> [--from <git-url>] [--brief <file>] [--dir <parent>] [--adopt] [--start <kickoff file>] [--json] — creates <parent>/<name>, git main, docs/PRD.md + small CLAUDE.md, hooks, hub brief + first card. --start (new projects only) also starts its orchestrator in Trantor with the file as first prompt; the kickoff may name input files for it to copy
  trantor genesis-kickoff  internal wake prompt selector from the checkout + signed project board
  trantor balances    how much credit is left on each CONFIGURED provider (from your profile) — refill before you stall — [--json]
  trantor machine     check --ssh <route> [--project <name>] [--json]; add, list or remove named machines
  trantor machine list --tailnet discovers devices
  trantor machine script [--account <name>] [--json] previews the invitation script with placeholders
  trantor machine setup <label> [--project <name>] [--step <id>] [--json]
  trantor machine test <label> --project <name> --agent claude|codex|kimi [--json] starts one agent there, waits for its commit and stops it
  trantor machine heartbeat install [--project <name>] | status | uninstall
  trantor capacity    the live ledger: budgets and resets, burn rate, machines, seats — [--json] [--version 1 [--snapshot <id>]]
  trantor recost      recompute sub-agent notional cost from on-disk transcripts + reseed the board (repair after upgrade) — [--dry-run]
  trantor capture-handoff  send a reviewed Capture bundle to a project, with crash-safe retries
  trantor intake     Capture tickets with no project: list | start <name> | file <project>
  ${WRITERS.card} — verify deployment of a done card (project orchestrator only)
  trantor capture    approve <card>: release a Capture ticket waiting for approval (policy: trantor policy capture)
  trantor handoff     finish this session NOW: write a handoff, open a fresh session that takes over, and close this one (manual baton)
  trantor advise      ask the Advisor directly (JSON on stdin; --demo to see it); --card <n> (repeatable) or {"cards":[<n>]} asks the hub planner — [--json] [--snapshot <id>] [--policy <v>]
  trantor dispatch    admit planned cards through the hub: --decision <id> [--card <n>] · status <attemptId> · preflight — [--json]
  trantor project     this checkout's identity: project [<id>] — records .trantor/project.json so a directory rename cannot orphan the board, pin and sessions
                      project remove <name> [--yes] — remove local entries and move the folder to Trash
                      project permissions <name> [ask|bypass] — whether <name>'s agents ask before acting or act without asking; no value prints it
  trantor hub         run the hub in the foreground (setup installs it as a service instead)
                      …or manage per-project hub pins: hub list · hub set <project> <url> · hub unset <project>
                      seats: which project lives in which directory — seats · seats add · seats up · seats login install
  trantor memory check [--project <dir>] [--json]  check note pins for stale or broken code
  trantor memory pin <note> | --all [--dry-run]  pin or re-pin notes from code mentions
  trantor state       a seat's working memory: show <seat> <card> [--json] · validate · reset --force · gc [--apply]
  trantor seat-why    WHY a seat is down (err file, logs, pids): seat-why <agent> [--json] — quota, auth, crash, or just no pane
  trantor seat-record the per-project seat record the advisor benches from (✓/∅/↩ per difficulty) — [--project p] [--reset <seat>] [--json]
  trantor fitness     read-only model fitness by provider/model/effort/harness/task/difficulty/machine — [--project p] [--json]
  trantor telemetry ship  send turn history to the hub — this seat's log, or every log with --all; prints stored/duplicates/dropped per file
  trantor inbox       THIS session's unread bus messages, signed (works under enforce) — [--all] [--consume] [--json]
  trantor policy      the autonomy ladder: show | set <project> <1-4> | link <a> <b> --reason "<why>"
  trantor proposals   agent-proposed permissions awaiting YOUR decision: [--all] | approve <id> [--note "…"] | deny <id> --note "…"
  trantor extensions  installed MCP servers, skills, plugins and marketplaces [--json] [--project <dir>] [--health]
  trantor duty        the always-on fleet duty agent: up | down | status — hub-escalated triage so you are not the switchboard
                      runs on sonnet by default (it never writes code); duty up --model <m> to pick, or --model inherit for the CLI default
  trantor orchestrate a per-project ORCHESTRATOR with a MISSION.md and a pulse: up [--every 10m] | down | status — the loop-orchestrator pattern
  trantor retire      retire orchestrator panes nothing is using — preview by default [--hours N] [--yes] [--json]
  trantor patrol      machine-wide resource sweep: crews/runners/workspaces/orphans — [--json] [--reap] (reap = dead rows + stale artifacts ONLY)
  trantor disk        where the disk went + the safe tier to reclaim — [--dry-run] [--clean] [--json] · install (hourly launchd/systemd)

Claude Code plugin (the orchestrator side):
  claude plugin marketplace add sashabogi/trantor && claude plugin install trantor
Docs: https://github.com/sashabogi/trantor`);
}
