#!/usr/bin/env node
// trantor doctor — the contract the desktop Agents view depends on.
// The app builds one harness card per crew-section entry by splitting "<brand>: <fact>". That grammar
// is load-bearing UI, not an internal detail: when the section also carried a colon-less aggregate
// ("no crew CLIs found"), the app rendered a phantom seat named "no" where a real harness belonged.
import { execFileSync, spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
let pass = 0, fail = 0;
const ok = (n, c, e = "") => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}${e ? " — " + e : ""}`); } };

// doctor exits non-zero when it finds issues, and "nothing installed" is precisely the case under
// test — so read stdout either way rather than treating a findings-exit as a harness failure.
const run = (path) => {
  const opts = { encoding: "utf8", env: { HOME: homedir(), PATH: path }, maxBuffer: 8 * 1024 * 1024 };
  try { return JSON.parse(execFileSync(process.execPath, [join(HERE, "bin", "doctor.mjs"), "--json"], opts)); }
  catch (e) { return JSON.parse(e.stdout); }
};
const crewOf = (r) => [...r.ok, ...r.issues, ...r.notes].filter(e => String(e.section || "").startsWith("crew"));
// The exact rule desktop/src/features/agents/Agents.tsx applies.
const brandsOf = (entries) => entries
  .map(e => { const i = e.message.indexOf(":"); return i > 0 ? e.message.slice(0, i).trim() : null; })
  .filter(Boolean);

console.log("\n# test-doctor — the harness grammar the Agents view parses");

// 1. A machine with seats installed: claude is one of them.
const rich = run(process.env.PATH);
const richBrands = brandsOf(crewOf(rich));
ok("claude is reported as a crew seat, not only as the orchestrator", richBrands.includes("claude"),
   `brands: ${richBrands.join(", ")}`);
ok("no brand is a bare English word from a sentence", !richBrands.some(b => ["no", "not", "none", "install"].includes(b.toLowerCase())),
   richBrands.join(", "));

// 2. A machine with NOTHING installed — the Finder-PATH case that produced the "no" card.
const bare = run("/usr/bin:/bin:/usr/sbin:/sbin");
const bareEntries = crewOf(bare);
const aggregate = bareEntries.find(e => /no crew CLIs found/.test(e.message));
ok("an empty machine still emits the aggregate warning", !!aggregate);
ok("the aggregate carries NO colon, so the view's rule can drop it", !!aggregate && !aggregate.message.includes(":"));
const bareBrands = brandsOf(bareEntries);
ok("parsing an empty machine invents no seat called 'no'", !bareBrands.includes("no"), bareBrands.join(", "));
ok("every surviving brand came from a real seat line", bareBrands.every(b => /^[a-z]/.test(b)), bareBrands.join(", "));

// 3. Key attribution. A provider key that authenticates BOTH the crew seats and Scrooge makes a
// spend spike unattributable — that is exactly how a $14 DeepSeek day took an
// investigation to explain, when Scrooge turned out to be 0.15% of the tokens on the key.
{
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const runHome = (home) => {
    const opts = { encoding: "utf8", env: { HOME: home, PATH: "/usr/bin:/bin" }, maxBuffer: 8 * 1024 * 1024 };
    try { return JSON.parse(execFileSync(process.execPath, [join(HERE, "bin", "doctor.mjs"), "--json"], opts)); }
    catch (e) { return JSON.parse(e.stdout); }
  };
  const mkHome = (crew, scrooge, opencode) => {
    const h = mkdtempSync(join(tmpdir(), "trantor-keys-"));
    mkdirSync(join(h, ".agent-bus"), { recursive: true });
    mkdirSync(join(h, ".token-scrooge"), { recursive: true });
    if (crew !== null) writeFileSync(join(h, ".agent-bus", ".env"), crew);
    if (scrooge !== null) writeFileSync(join(h, ".token-scrooge", ".env"), scrooge);
    if (opencode) {
      mkdirSync(join(h, ".config", "opencode"), { recursive: true });
      writeFileSync(join(h, ".config", "opencode", "opencode.json"), JSON.stringify(opencode));
    }
    return h;
  };
  const keySection = (r) => [...r.ok, ...r.issues, ...r.notes].filter(e => String(e.section || "").startsWith("provider keys"));

  // (a) no crew layer at all — the seat falls through to Scrooge's key
  const SECRET = "sk-1111secretmiddle2222";
  let r = runHome(mkHome(null, `DEEPSEEK_API_KEY=${SECRET}\n`));
  let sec = keySection(r);
  ok("a crew seat falling through to Scrooge's key is reported as double duty",
    sec.some(e => /DEEPSEEK_API_KEY.*share ONE key/.test(e.message)), sec.map(e => e.message).join(" | "));
  ok("…and it raises exactly ONE issue, not one per provider",
    r.issues.filter(e => String(e.section || "").startsWith("provider keys")).length === 1);
  ok("the key itself is NEVER printed in full",
    !JSON.stringify(r).includes(SECRET), "the raw key leaked into the report");
  ok("…but enough of it shows to match a line item on the provider's bill",
    sec.some(e => e.message.includes("2222")));

  // (a2) a seat whose provider config holds a LITERAL key never reads the env var, so a shared value
  // there costs nothing. Flagging it is noise — five of the first seven findings were this.
  r = runHome(mkHome(null, `ZAI_API_KEY=${SECRET}\n`, { provider: { "zai-coding-plan": { options: { apiKey: "literal-plan-key" } } } }));
  sec = keySection(r);
  ok("a provider with a LITERAL key in its own config is reported as Scrooge-only, not shared",
    sec.some(e => /ZAI_API_KEY.*Scrooge only/.test(e.message)), sec.map(e => e.message).join(" | "));

  // (a3) …but "{env:VAR}" resolves from the environment at run time, so that seat DOES read the var.
  // Conflating the two reported a correctly-split key as "no crew seat reads this var".
  r = runHome(mkHome(null, `DEEPSEEK_API_KEY=${SECRET}\n`, { provider: { deepseek: { options: { apiKey: "{env:DEEPSEEK_API_KEY}" } } } }));
  sec = keySection(r);
  ok("an {env:…} template still counts as the seat reading the env var",
    sec.some(e => /DEEPSEEK_API_KEY.*share ONE key/.test(e.message)), sec.map(e => e.message).join(" | "));

  // (b) the crew has its OWN key — the whole point of the split
  r = runHome(mkHome(`DEEPSEEK_API_KEY=sk-9999crewkey8888\n`, `DEEPSEEK_API_KEY=${SECRET}\n`));
  sec = keySection(r);
  ok("a crew key of its own clears the double-duty finding",
    !sec.some(e => /share ONE key/.test(e.message)), sec.map(e => e.message).join(" | "));
  ok("…and doctor says the two are separately billable",
    sec.some(e => /separate keys/.test(e.message)), sec.map(e => e.message).join(" | "));
  ok("…naming the crew layer as the source, so precedence is legible",
    sec.some(e => /agent-bus\/\.env \(crew\)/.test(e.message)), sec.map(e => e.message).join(" | "));
}

// 4. The duty row. The fleet watcher sat dead for four days while everything
// else reported green — a dead watcher raises no error, it just stops nudging. The doctor must
// make every duty state loud, each with its fix.
{
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const http = await import("node:http");
  const dutyIssues = (r) => r.issues.filter(e => String(e.section || "").startsWith("duty seat"));
  const dutyOks = (r) => r.ok.filter(e => String(e.section || "").startsWith("duty seat"));
  // A stand-in fleet hub whose duty state the drill controls per case.
  const hubState = { dutySession: "", sessions: [] };
  const fh = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    res.writeHead(200, { "content-type": "application/json" });
    if (u.pathname === "/overseer/status") return res.end(JSON.stringify({ dutySession: hubState.dutySession }));
    if (u.pathname === "/peers") return res.end(JSON.stringify({ sessions: hubState.sessions }));
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => fh.listen(0, "127.0.0.1", r));
  const FURL = `http://127.0.0.1:${fh.address().port}`;
  const mkDutyHome = (files = {}) => {
    const h = mkdtempSync(join(tmpdir(), "trantor-duty-"));
    mkdirSync(join(h, ".agent-bus"), { recursive: true });
    writeFileSync(join(h, ".agent-bus", "config.json"), JSON.stringify({ url: FURL, ownerIdentity: "admin" }));
    for (const [p, c] of Object.entries(files)) {
      const f = join(h, p); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, c);
    }
    return h;
  };
  // Async spawn, never spawnSync: the fake hub lives in THIS process, so a synchronous child
  // would block the event loop that has to answer the doctor's hub reads (the same trap
  // test-duty-seat.mjs documents for its mock hub).
  const runDuty = (home) => new Promise((resolve) => {
    const kid = spawn(process.execPath, [join(HERE, "bin", "doctor.mjs"), "--json"], {
      env: { HOME: home, PATH: "/usr/bin:/bin" },
    });
    let so = "";
    kid.stdout?.on?.("data", (d) => (so += d));
    kid.on("close", () => { try { resolve(JSON.parse(so)); } catch (e) { resolve({ ok: [], issues: [], notes: [], _err: String(e) }); } });
  });

  // (a) nothing anywhere — the exact state of 08-27→31
  hubState.dutySession = ""; hubState.sessions = [];
  let h = mkDutyHome();
  let r = await runDuty(h);
  ok("no duty process, no keepalive, no hub seat → nobody is watching the fleet",
    dutyIssues(r).some(e => /nobody is watching the fleet/.test(e.message)), JSON.stringify(dutyIssues(r)));
  ok("…and the fix names trantor duty up with the keepalive it installs",
    dutyIssues(r).some(e => /trantor duty up/.test(e.fix || "") && /com\.trantor\.duty/.test(e.fix || "")), JSON.stringify(dutyIssues(r).map(e => e.fix)));

  // (b) seat process up, hub beat fresh — the healthy state
  hubState.dutySession = "claude:trantor-duty";
  hubState.sessions = [{ session: "claude:trantor-duty", lastSeen: Date.now() }];
  h = mkDutyHome({ ".agent-bus/duty.pid": String(process.pid) });   // a LIVE pid: this drill process
  r = await runDuty(h);
  ok("a running seat with a fresh beat reads as running", dutyOks(r).some(e => /running \(pid/.test(e.message) && /beat just now/.test(e.message)),
    JSON.stringify(dutyOks(r)));

  // (c) process up but the hub heard nothing for 20 minutes — running deaf
  hubState.sessions = [{ session: "claude:trantor-duty", lastSeen: Date.now() - 20 * 60 * 1000 }];
  h = mkDutyHome({ ".agent-bus/duty.pid": String(process.pid) });
  r = await runDuty(h);
  ok("a live process with a stale beat is reported as running deaf",
    dutyIssues(r).some(e => /running deaf/.test(e.message)), JSON.stringify(dutyIssues(r)));

  // (d) the hub still points at a seat with no process — escalations into a hole
  hubState.sessions = [{ session: "claude:trantor-duty", lastSeen: Date.now() }];
  h = mkDutyHome();
  r = await runDuty(h);
  ok("a hub pointer with no process behind it is flagged",
    dutyIssues(r).some(e => /go into a hole/.test(e.message)), JSON.stringify(dutyIssues(r)));

  // (e) keepalive installed but the seat down — launchd should have relaunched it
  hubState.dutySession = ""; hubState.sessions = [];
  h = mkDutyHome({ "Library/LaunchAgents/com.trantor.duty.plist": "<plist><dict><key>KeepAlive</key><true/></dict></plist>" });
  r = await runDuty(h);
  ok("an installed keepalive with a dead seat accuses launchd, not silence",
    dutyIssues(r).some(e => /keepalive installed but the seat is down/.test(e.message)), JSON.stringify(dutyIssues(r)));

  // (f)–(i) #14646: ALIVE is not AWAKE. The duty process once sat up for three days on a node
  // binary a Homebrew upgrade had deleted mid-flight — parked, turnless, looking healthy. A seat
  // that is up must have turned within 24h, and the fault says WHEN it last turned.
  const turnLog = (rows) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  const HOUR = 3600 * 1000;
  hubState.dutySession = "claude:trantor-duty";
  hubState.sessions = [{ session: "claude:trantor-duty", lastSeen: Date.now() }];
  h = mkDutyHome({
    ".agent-bus/duty.pid": String(process.pid),
    ".agent-bus/logs/claude-trantor-duty.jsonl": turnLog([{ ts: Date.now() - 5 * 60 * 1000, persona: "claude", turn: 7 }]),
  });
  r = await runDuty(h);
  ok("a live seat with a fresh turn reports the turn, not a fault",
    dutyOks(r).some(e => /turned \d+m ago/.test(e.message)) && !dutyIssues(r).some(e => /turnless|NO turn/.test(e.message)),
    JSON.stringify([...dutyOks(r), ...dutyIssues(r)]));

  hubState.sessions = [{ session: "claude:trantor-duty", lastSeen: Date.now() }];
  const stale = Date.now() - 52 * HOUR;
  h = mkDutyHome({
    ".agent-bus/duty.pid": String(process.pid),
    ".agent-bus/logs/claude-trantor-duty.jsonl": turnLog([{ ts: stale, persona: "claude", boot: true }, { ts: stale, persona: "claude", turn: 3 }]),
  });
  r = await runDuty(h);
  ok("a live seat whose last turn is 2 days old is ALIVE but turnless, with the time it last turned",
    dutyIssues(r).some(e => /ALIVE but turnless/.test(e.message) && /last turn was 2d ago/.test(e.message) && /nothing has triaged the fleet since/.test(e.message))
    && dutyIssues(r).every(e => !/running deaf/.test(e.message) || /turnless/.test(e.message)),
    JSON.stringify(dutyIssues(r)));
  ok("…and the fix restarts the seat",
    dutyIssues(r).some(e => /trantor duty up/.test(e.fix || "")), JSON.stringify(dutyIssues(r).map(e => e.fix)));

  h = mkDutyHome({
    ".agent-bus/duty.pid": String(process.pid),
    ".agent-bus/logs/claude-trantor-duty.jsonl": turnLog([{ ts: Date.now() - 60 * 1000, persona: "claude", boot: true }]),
  });
  r = await runDuty(h);
  ok("a seat restarted a minute ago with no turn yet is a note, not a fault",
    r.notes.some(e => String(e.section || "").startsWith("duty seat") && /restarted \d+m ago — no turn yet/.test(e.message))
    && !dutyIssues(r).some(e => /turnless|NO turn/.test(e.message)),
    JSON.stringify(r.notes.filter(e => String(e.section || "").startsWith("duty seat"))));

  h = mkDutyHome({ ".agent-bus/duty.pid": String(process.pid) });
  r = await runDuty(h);
  ok("a live seat with no turn log at all is flagged as never having woken",
    dutyIssues(r).some(e => /NO turn on record/.test(e.message)), JSON.stringify(dutyIssues(r)));

  fh.close();
}

// 6. #14646 launch agents: a Homebrew node upgrade deletes the versioned Cellar path older
// launchers pinned, launchd restarts the job into exit 126, and the seat dies silently while
// everything else looks installed. The doctor flags every gone program path, every pinned Cellar
// path (wrong even while it exists), and the duty launcher's own exec line (node INSIDE the script).
{
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { keepalivePlist, wakeNudgeLauncherBody } = await import("../../bin/wake-nudge.mjs");
  const { writeServiceLauncher } = await import("../../lib/launchd.mjs");
  const { nodeResolverSnippet } = await import("../../lib/launch-node.mjs");
  const HOUR = 3600 * 1000;
  const agentsIssues = (r) => r.issues.filter(e => String(e.section || "").startsWith("launch agents"));
  const agentsOks = (r) => r.ok.filter(e => String(e.section || "").startsWith("launch agents"));
  const hubState = { dutySession: "", sessions: [] };
  const http = await import("node:http");
  const fh = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    res.writeHead(200, { "content-type": "application/json" });
    if (u.pathname === "/overseer/status") return res.end(JSON.stringify({ dutySession: hubState.dutySession }));
    if (u.pathname === "/peers") return res.end(JSON.stringify({ sessions: hubState.sessions }));
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => fh.listen(0, "127.0.0.1", r));
  const FURL = `http://127.0.0.1:${fh.address().port}`;
  const mkHome = (files = {}) => {
    const h = mkdtempSync(join(tmpdir(), "trantor-agents-"));
    mkdirSync(join(h, ".agent-bus"), { recursive: true });
    writeFileSync(join(h, ".agent-bus", "config.json"), JSON.stringify({ url: FURL }));
    for (const [p, c] of Object.entries(files)) {
      const f = join(h, p); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, c);
    }
    return h;
  };
  const runHome = (home) => new Promise((resolve) => {
    const kid = spawn(process.execPath, [join(HERE, "bin", "doctor.mjs"), "--json"], {
      env: { HOME: home, PATH: "/usr/bin:/bin" },
    });
    let so = "";
    kid.stdout?.on?.("data", (d) => (so += d));
    kid.on("close", () => { try { resolve(JSON.parse(so)); } catch (e) { resolve({ ok: [], issues: [], notes: [], _err: String(e) }); } });
  });

  // (a) healthy: modern plists that resolve node at exec time, every program present
  let h = mkHome({});
  const agentsDir = join(h, "Library", "LaunchAgents"); mkdirSync(agentsDir, { recursive: true });
  const script = join(h, "bin", "wake-nudge.mjs"); mkdirSync(join(h, "bin"), { recursive: true }); writeFileSync(script, "");
  writeFileSync(join(h, "Library", "LaunchAgents", "com.trantor.wake-nudge.plist"),
    keepalivePlist({ bus: join(h, ".agent-bus"), home: h, path: "/usr/bin:/bin" }));
  // #15497: the plist execs the named launcher; the launcher carries the exec-time node resolver
  writeServiceLauncher({ bus: join(h, ".agent-bus"), name: "trantor-wake-nudge", body: wakeNudgeLauncherBody({ hub: FURL, script }) });
  writeFileSync(join(h, "Library", "LaunchAgents", "com.trantor.duty.plist"),
    `<plist version="1.0"><dict><key>Label</key><string>com.trantor.duty</string><key>ProgramArguments</key><array><string>/bin/bash</string><string>${join(h, ".agent-bus", "duty-launch.sh")}</string></array></dict></plist>`);
  mkdirSync(join(h, ".agent-bus", "trantor-duty"), { recursive: true });
  writeFileSync(join(h, ".agent-bus", "duty-launch.sh"),
    `#!/bin/bash\nexport PATH='/usr/bin:/bin'\n${nodeResolverSnippet()}\nexec "$NODE_BIN" ${JSON.stringify(join(HERE, "bin", "crew-runner.mjs"))} 'claude' ${JSON.stringify(join(h, ".agent-bus", "trantor-duty"))}\n`);
  let r = await runHome(h);
  ok("healthy modern launchers (exec-time node) read as ok, with no agent flagged",
    agentsOks(r).some(e => /every com\.trantor\.\* launch agent's program path exists \(2 agents\)/.test(e.message))
    && agentsIssues(r).length === 0,
    JSON.stringify([...agentsOks(r), ...agentsIssues(r)]));

  // (b) the incident itself: an old plist pinning a Cellar node (still present) plus a gone script
  h = mkHome({});
  mkdirSync(join(h, "Library", "LaunchAgents"), { recursive: true });
  const fakeCellarNode = join(h, "fakebrew", "Cellar", "node", "26.7.0", "bin", "node");
  mkdirSync(dirname(fakeCellarNode), { recursive: true }); writeFileSync(fakeCellarNode, "#!/bin/sh\n");
  writeFileSync(join(h, "Library", "LaunchAgents", "com.trantor.wake-nudge.plist"),
    `<plist version="1.0"><dict><key>Label</key><string>com.trantor.wake-nudge</string><key>ProgramArguments</key><array><string>${fakeCellarNode}</string><string>/nowhere/bin/wake-nudge.mjs</string><string>run</string></array></dict></plist>`);
  r = await runHome(h);
  ok("a plist pinning an existing Cellar node is flagged as a time bomb (wrong even while it exists)",
    agentsIssues(r).some(e => /com\.trantor\.wake-nudge: pins a versioned Homebrew Cellar path/.test(e.message) && e.message.includes(fakeCellarNode)),
    JSON.stringify(agentsIssues(r).map(e => e.message)));
  ok("…and its missing program path is a separate fault",
    agentsIssues(r).some(e => /program path does not exist — \/nowhere\/bin\/wake-nudge\.mjs/.test(e.message)), JSON.stringify(agentsIssues(r).map(e => e.message)));
  ok("…with the fix that rewrites the plist",
    agentsIssues(r).some(e => /trantor duty up/.test(e.fix || "")), JSON.stringify(agentsIssues(r).map(e => e.fix)));

  // (c) the duty launcher carries its node INSIDE the script: an old exec line is caught there
  h = mkHome({
    ".agent-bus/duty-launch.sh": `#!/bin/bash\nexport RUNNER_RULES='patrol with node /gone/patrol.mjs'\nexec "/opt/homebrew/Cellar/node/26.7.0/bin/node" "/gone/crew-runner.mjs" claude "/gone/dir"\n`,
  });
  r = await runHome(h);
  ok("an old duty-launch.sh exec'ing a deleted Cellar node is flagged on the script itself",
    agentsIssues(r).some(e => /duty launcher \(duty-launch\.sh\).*Cellar/.test(e.message) && /\/opt\/homebrew\/Cellar\/node\/26\.7\.0\/bin\/node/.test(e.message)),
    JSON.stringify(agentsIssues(r).map(e => e.message)));
  ok("…and paths inside the exported rules are not launcher programs",
    !agentsIssues(r).some(e => /patrol\.mjs/.test(e.message)), JSON.stringify(agentsIssues(r).map(e => e.message)));

  // (c2) #15497: a named launcher whose script is gone is flagged on the launcher, with its fix
  h = mkHome({});
  writeServiceLauncher({ bus: join(h, ".agent-bus"), name: "trantor-wake-nudge", body: wakeNudgeLauncherBody({ hub: FURL, script: "/gone/bin/wake-nudge.mjs" }) });
  r = await runHome(h);
  ok("a named launcher exec'ing a deleted script is flagged on the launcher itself",
    agentsIssues(r).some(e => /launcher \(trantor-wake-nudge\): program path does not exist — \/gone\/bin\/wake-nudge\.mjs/.test(e.message) && /trantor duty up/.test(e.fix || "")),
    JSON.stringify(agentsIssues(r)));

  // (d) no ~/Library/LaunchAgents at all: the section says so quietly
  h = mkHome({});
  r = await runHome(h);
  ok("a machine with no LaunchAgents gets a skip note, never a fault",
    r.notes.some(e => String(e.section || "").startsWith("launch agents") && /no ~\/Library\/LaunchAgents/.test(e.message))
    && agentsIssues(r).length === 0,
    JSON.stringify(r.notes.filter(e => String(e.section || "").startsWith("launch agents"))));

  fh.close();
}

// 5. Claude Code version states (#14030): below the audited minimum warns with the CLI's own
// updater as the fix, newer than verified is a quiet note, in range is ok — and the parse
// accepts the "(Claude Code)" suffix `claude --version` really prints.
{
  const { mkdtempSync, writeFileSync, chmodSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const mkClaude = (version) => {
    const d = mkdtempSync(join(tmpdir(), "trantor-claude-"));
    writeFileSync(join(d, "claude"), `#!/bin/sh\necho "${version}"\n`);
    chmodSync(join(d, "claude"), 0o755);
    return d;
  };
  const runClaude = (binDir) => {
    const opts = { encoding: "utf8", env: { HOME: homedir(), PATH: `${binDir}:/usr/bin:/bin` }, maxBuffer: 8 * 1024 * 1024 };
    try { return JSON.parse(execFileSync(process.execPath, [join(HERE, "bin", "doctor.mjs"), "--json"], opts)); }
    catch (e) { return JSON.parse(e.stdout); }
  };

  // (a) below the audited minimum — the one loud state, with claude update as the fix
  let r = runClaude(mkClaude("2.1.100 (Claude Code)"));
  let sec = [...r.ok, ...r.issues, ...r.notes].filter(e => String(e.section || "").startsWith("claude"));
  ok("below the audited minimum warns with installed, needed and the feature that needs it",
    sec.some(e => /claude 2\.1\.100 \(Claude Code\) is older than Trantor has audited \(2\.1\.215\)/.test(e.message) && /Mode menu needs 2\.1\.326/.test(e.message)),
    sec.map(e => e.message).join(" | "));
  ok("…and the fix is Claude Code's own updater, never a guess",
    sec.some(e => (e.fix || "").startsWith("claude update")), sec.map(e => e.fix).join(" | "));

  // (b) in range — ok, and the "(Claude Code)" suffix parses
  r = runClaude(mkClaude("2.1.331 (Claude Code)"));
  ok("the suffix claude --version really prints parses, and in range reads ok",
    r.ok.some(e => /claude 2\.1\.331 \(Claude Code\) within the verified range \(2\.1\.215–2\.1\.331\)/.test(e.message)),
    r.ok.filter(e => String(e.section || "").startsWith("claude")).map(e => e.message).join(" | "));

  // (c) newer than verified — a quiet note, never a warning
  r = runClaude(mkClaude("2.1.400 (Claude Code)"));
  const asNote = r.notes.some(e => /claude 2\.1\.400 \(Claude Code\) is newer than the releases Trantor has verified \(up to 2\.1\.331\)/.test(e.message));
  const asIssue = r.issues.some(e => /is newer than the releases Trantor has verified/.test(e.message));
  ok("newer than the verified range is a quiet note, never a warning", asNote && !asIssue,
    r.notes.filter(e => String(e.section || "").startsWith("claude")).map(e => e.message).join(" | "));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
