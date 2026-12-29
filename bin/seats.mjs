#!/usr/bin/env node
import { serviceSpec } from "../lib/service-catalog.mjs";
// trantor seats — declare which project lives in which directory, see which ones are missing, and
// put them back after a reboot that reopened every window in $HOME. Run with no arguments for the
// full command list.
import { isMain } from "../lib/is-main.mjs";
import { existsSync, writeFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { busDir, devRootFor } from "../lib/project.mjs";
import { programArgumentsXml, serviceLauncherPath, writeServiceLauncher } from "../lib/launchd.mjs";
import {
  readSeats, declareSeat, undeclareSeat, seatStatus,
  launchSeat, suggestSeats, projectForDir, waitForHerdr,
} from "../lib/seats.mjs";

const args = process.argv.slice(2);
const sub = args[0] || "status";
const flag = (n) => args.includes(`--${n}`);
const rest = args.slice(1).filter(a => !a.startsWith("--"));
const IS_MAIN = isMain(import.meta.url);

const G = "\x1b[32m", O = "\x1b[1;38;5;208m", D = "\x1b[2m", R = "\x1b[0m";
const LABEL = serviceSpec("seats").label;
const PLIST = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);

function printStatus() {
  const rows = seatStatus();
  if (!rows.length) {
    console.log("No seats declared yet.");
    console.log(`Declare the one you are standing in:  ${O}trantor seats add ${projectForDir(process.cwd())}${R}`);
    console.log(`…or adopt every pinned project under a workspace:  ${O}trantor seats adopt ${devRootFor()}${R}`);
    return 0;
  }
  const w = Math.max(...rows.map(r => r.project.length), 7);
  console.log(`${D}seat${" ".repeat(Math.max(0, w - 4))}  status              directory${R}`);
  for (const r of rows) {
    const status = r.live ? `${G}live${R} ${D}(${r.agent} ${r.pid !== null ? r.pid : `pane ${r.pane}`})${R}`
      : r.state === "unknown" ? `${O}UNKNOWN${R}`
      : r.exists ? `${O}MISSING${R}` : `${O}NO DIR${R}`;
    // (why is printed below for anything not live)
    const pad = " ".repeat(Math.max(0, w - r.project.length));
    console.log(`${r.project}${pad}  ${status}${" ".repeat(Math.max(1, 20 - (r.live ? 4 + String(r.pid !== null ? r.pid : `pane ${r.pane}`).length + r.agent.length + 4 : 7)))}${D}${r.dir}${R}`);
    if (!r.live && r.why) console.log(`${" ".repeat(w + 2)}${D}${r.why}${R}`);
    if (r.via !== "pin") console.log(`${" ".repeat(w + 2)}${O}⚠ hub not pinned${R} ${D}— resolves to ${r.hub} via ${r.via}; pin it: trantor hub set ${r.project} <url>${R}`);
  }
  const miss = rows.filter(r => r.state === "missing" && r.exists);
  const unk = rows.filter(r => r.state === "unknown");
  console.log("");
  if (miss.length) {
    console.log(`${O}${miss.length} seat(s) not running${R}: ${miss.map(m => m.project).join(", ")}`);
    console.log(`Bring them back:  ${O}trantor seats up${R}`);
  } else if (unk.length) {
    console.log(`${O}${unk.length} seat(s) in an unknown state${R}: ${unk.map(u => u.project).join(", ")}`);
    console.log(`${D}Unknown is not missing — nothing is launched for them until the state is provable.${R}`);
  } else {
    console.log(`${G}every declared seat is live${R}`);
  }
  return miss.length ? 1 : 0;
}

function trantorBin() {
  try { return execFileSync("/usr/bin/which", ["trantor"], { encoding: "utf8" }).trim() || "trantor"; }
  catch { return "trantor"; }
}

// One-shot login job, deliberately NOT KeepAlive: a failing KeepAlive job relaunches forever (it
// once drove this machine to load 490). #15497: launchd execs <bus>/launchers/trantor-seats, so
// Login Items shows the restorer by name instead of "bash".
export function launcherBody(delay, bin = trantorBin()) {
  const shquote = (v) => `'${String(v).replaceAll("'", `'\\''`)}'`;
  // the exec on its own line: the doctor reads a launcher's `exec` line to check the CLI exists
  return `sleep ${delay}\nexec ${shquote(bin)} seats up --login\n`;
}

export function plistBody(delay, launcher = serviceLauncherPath(busDir(), "trantor-seats")) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  ${programArgumentsXml(launcher)}
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>/tmp/trantor-seats-login.log</string>
  <key>StandardErrorPath</key><string>/tmp/trantor-seats-login.log</string>
</dict>
</plist>
`;
}

// CLI only: the module-level switch must not fire when a test imports the plist builders.
if (IS_MAIN) switch (sub) {
  case "status": case "list": case "ls":
    process.exit(printStatus());
    break;

  case "add": {
    const project = rest[0] || projectForDir(process.cwd());
    const dir = resolve(rest[1] || process.cwd());
    const agentArg = (args.find(a => a.startsWith("--agent=")) || "").split("=")[1] || "claude";
    try {
      const s = declareSeat(project, dir, agentArg);
      console.log(`${G}declared${R} ${s.project} → ${s.dir} ${D}(agent: ${s.agent})${R}`);
      const natural = projectForDir(dir);
      if (natural !== project) {
        console.log(`${O}⚠ that directory registers as "${natural}", not "${project}"${R}`);
        console.log(`  A session started there will come up as "${natural}" — so this seat would never match.`);
        console.log(`  Either declare it as "${natural}", or set RELAY_PROJECT=${project} when starting it.`);
      }
    } catch (e) { console.error(`error: ${e.message}`); process.exit(1); }
    break;
  }

  case "remove": case "rm": {
    const project = rest[0];
    if (!project) { console.error("usage: trantor seats remove <project>"); process.exit(1); }
    console.log(undeclareSeat(project) ? `removed ${project}` : `${project} was not declared`);
    break;
  }

  case "adopt": {
    const workspace = resolve(rest[0] || devRootFor());
    const found = suggestSeats(workspace);
    if (!found.length) { console.log(`nothing to adopt under ${workspace} (every pinned project is already declared, or has no directory there)`); break; }
    console.log(`Found ${found.length} pinned project(s) with a directory under ${workspace}:`);
    for (const f of found) console.log(`  ${f.project} → ${f.dir}`);
    if (!flag("yes")) { console.log(`\nRe-run with ${O}--yes${R} to declare them.`); break; }
    for (const f of found) { try { declareSeat(f.project, f.dir); console.log(`${G}declared${R} ${f.project}`); } catch (e) { console.error(`  skip ${f.project}: ${e.message}`); } }
    break;
  }

  case "up": {
    const only = rest;
    const login = flag("login");
    // #8716: the login job races herdr's pane restore — a seat judged missing before its pane is
    // back gets launched as a second Terminal window. Wait bounded, then never launch on UNKNOWN.
    const herdr = login ? await waitForHerdr() : undefined;
    if (herdr && !herdr.ok) {
      console.log(`[${new Date().toISOString()}] herdr is installed but did not answer within 120s — its panes may still be restoring, so no seat can be judged missing; launching nothing`);
      break;
    }
    const rows = seatStatus(undefined, herdr).filter(r => !only.length || only.includes(r.project));
    const unknowns = rows.filter(r => r.state === "unknown");
    const miss = rows.filter(r => r.state === "missing" && r.exists);
    const when = login ? `[${new Date().toISOString()}] ` : "";
    for (const u of unknowns) console.log(`${when}${O}unknown, not launching${R}: ${u.project} — ${u.why}`);
    if (!miss.length) {
      if (!login) console.log(`${G}nothing to do — every declared seat is live or unknown${R}`);
      else console.log(`${when}nothing launched${unknowns.length ? ` — ${unknowns.length} seat(s) unknown, see above` : "; every declared seat is live"}`);
      break;
    }
    // A guard rail, not a policy: restoring a dozen seats at once is never what anyone meant, and
    // at login it would be actively hostile.
    const CAP = 6;
    if (miss.length > CAP && !flag("force")) {
      console.error(`${O}${miss.length} seats are missing — refusing to restore that many at once.${R}`);
      console.error(`Name the ones you want (trantor seats up <project>…), or pass --force.`);
      process.exit(1);
    }
    for (const m of miss) {
      const r = launchSeat(m, { dryRun: flag("dry-run") });
      if (r.launched) console.log(`${when}${G}restored${R} ${m.project} — ${m.dir}`);
      else if (flag("dry-run")) console.log(`${when}would run: ${r.command}`);
      else console.log(`${when}${O}not launched${R} for ${m.project} — run it yourself: ${r.command}${r.error ? ` (${r.error})` : ""}`);
    }
    break;
  }

  case "login": {
    const action = rest[0] || "status";
    if (action === "install") {
      if (process.platform !== "darwin") { console.error("the login agent is macOS-only"); process.exit(1); }
      const delay = Number(rest[1] || 60);
      const sane = Number.isFinite(delay) && delay >= 0 ? delay : 60;
      // #15497: the named launcher carries the sleep+exec body; the plist points at it.
      const launcher = writeServiceLauncher({ bus: busDir(), name: "trantor-seats", body: launcherBody(sane), login: true });
      writeFileSync(PLIST, plistBody(sane, launcher));
      try { execFileSync("/bin/launchctl", ["bootout", `gui/${process.getuid()}/${LABEL}`], { stdio: "ignore" }); } catch {}
      // Deliberately NOT bootstrapped here: RunAtLoad fires on bootstrap, and installing a RECOVERY
      // job must never immediately reopen the very sessions the operator is holding closed (it once
      // very nearly did). The plist on disk is the install; launchd loads it at the next login.
      // --now is the explicit opt-in for right this second.
      if (flag("now")) {
        try {
          execFileSync("/bin/launchctl", ["bootstrap", `gui/${process.getuid()}`, PLIST], { stdio: "ignore" });
          console.log(`${G}installed and started${R} — missing seats reopen in ${delay}s, and after every login.`);
        } catch (e) { console.error(`wrote ${PLIST} but launchctl bootstrap failed: ${e?.message || e}`); process.exit(1); }
      } else {
        console.log(`${G}installed${R} — takes effect at your NEXT login: missing seats reopen in their own directories, ${delay}s in.`);
        console.log(`${D}Nothing was launched now. Use \`trantor seats up\` to recover seats in this session, or --now to start the job immediately.${R}`);
      }
      console.log(`${D}plist: ${PLIST}   log: /tmp/trantor-seats-login.log${R}`);
      console.log(`${D}one-shot job, no KeepAlive — it runs once per login and exits.${R}`);
    } else if (action === "uninstall") {
      try { execFileSync("/bin/launchctl", ["bootout", `gui/${process.getuid()}/${LABEL}`], { stdio: "ignore" }); } catch {}
      if (existsSync(PLIST)) { unlinkSync(PLIST); console.log("removed the login agent"); }
      else console.log("no login agent installed");
    } else {
      const installed = existsSync(PLIST);
      if (installed) {
        let loaded = false;
        try { loaded = execFileSync("/bin/launchctl", ["list"], { encoding: "utf8" }).split("\n").some(l => l.includes(LABEL)); } catch {}
        console.log(`login agent ${G}INSTALLED${R} ${D}(${PLIST})${R}`);
        console.log(loaded ? `${D}loaded now — it will also run at each login${R}`
                           : `${D}not loaded in this session; launchd loads it at your next login (that is the normal state)${R}`);
      } else {
        console.log(`Install it with:  ${O}trantor seats login install${R}`);
      }
    }
    break;
  }

  default:
    console.log(`usage: trantor seats [status|add|remove|adopt|up|login]

  status                    which declared seats are live, which are missing (default)
  add <project> [dir]       declare a seat (dir defaults to cwd; --agent=claude|codex|opencode)
  remove <project>          undeclare a seat
  adopt [workspace] --yes   declare every pinned project that has a directory there
  up [project…]             restore each missing seat as a herdr pane, in its own directory
                            (--dry-run to see the commands, --force past the 6-seat cap)
  login install [delay]     reopen missing seats automatically after a reboot (--now to start it immediately)
  login uninstall|status

Seats live in ~/.agent-bus/config.json alongside the hub pins. A seat is "live" when a real agent
process (or its herdr pane) is standing in its directory — not when something on the hub claims
that name. A seat whose holder cannot be proven absent is UNKNOWN: recovery never launches into it.`);
    process.exit(readSeats() ? 0 : 0);
}
