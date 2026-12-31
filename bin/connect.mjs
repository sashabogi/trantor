#!/usr/bin/env node
// trantor connect — wire every AI coding CLI on this machine to the bus, in one shot (idempotent;
// --dry-run touches nothing). Writes the one "relay" MCP entry into each CLI's own config format,
// with a timestamped .bak backup on first change. Claude Code rides the plugin: verified, not patched.
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, realpathSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "../lib/jsonc.mjs";
import { resolveProjectInfo, resolveHubInfo, gitRoot, writeProjectId, PROJECT_MARKER } from "../lib/project.mjs";
import { BRIEF_MARKER, orchestratorBrief, upsertBriefBlock } from "../lib/dispatcher/preflight.mjs";

const DRY = process.argv.includes("--dry-run");
const MCP = join(dirname(dirname(fileURLToPath(import.meta.url))), "mcp.mjs");
// Connect-time truth stamped into every relay entry env (#7893): the project this checkout resolves
// to and the hub THAT project resolves to. Some CLIs spawn MCP with a scrubbed env where even `git`
// is missing, so the stamp is the belt; the worktree path rule in lib/project.mjs stays primary.
// Env wins in resolveHubInfo, so these keys are REFRESHED on every connect run — re-run after a pin change.
const PROJECT_INFO = resolveProjectInfo(process.cwd());
const PROJECT_AT_CONNECT = PROJECT_INFO.project;
const URL_ = resolveHubInfo(PROJECT_AT_CONNECT).url;
// #14536: graft is no longer an agent MCP server; connect removes the entries older versions wrote.
// The [mcp_servers.graft] table up to the next table, and the comment line connect wrote for it,
// which a later relay env refresh can leave separated from the table.
function removeCodexGraft(toml) {
  return toml
    .replace(/^# trantor — Graft[^\n]*\n/m, "")
    .replace(/^\[mcp_servers\.graft\]\n(?:(?!\[)[^\n]*\n?)*/m, "")
    .replace(/\n{3,}/g, "\n\n");
}
const has = (cmd) => { try { execSync(`command -v ${cmd}`, { stdio: "ignore", shell: "/bin/sh" }); return true; } catch { return false; } };
const stamp = new Date().toISOString().slice(0, 10);
const backup = (p) => { const b = `${p}.bak-${stamp}`; if (!existsSync(b)) copyFileSync(p, b); return b; };
const out = [];
const report = (cli, status, detail = "") => out.push({ cli, status, detail });

function patchJson(path, mutate) {
  const exists = existsSync(path);
  let d, raw = "";
  try { raw = exists ? readFileSync(path, "utf8") : ""; d = exists && raw.trim() ? parseJsonc(raw) : {}; }
  catch { return "unparseable, skipped (left untouched)"; }
  const before = JSON.stringify(d);
  mutate(d);
  if (JSON.stringify(d) === before) return "already wired";
  // A JSONC file (comments, trailing commas) would lose its comments if rewritten as JSON:
  // leave it as the user wrote it and say what to add.
  let strict = true;
  try { if (exists && raw.trim()) JSON.parse(raw); } catch { strict = false; }
  if (!strict) {
    // Name the keys only: the file can hold the user's own secrets, so no values are printed.
    const was = parseJsonc(raw);
    const keys = Object.keys(d).filter(k => JSON.stringify(d[k]) !== JSON.stringify(was[k]));
    return `has comments, left untouched: add the Trantor entry under ${keys.join(", ") || "the top level"} by hand`;
  }
  if (!DRY) {
    if (exists) backup(path); else mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(d, null, 2) + "\n");
  }
  return exists ? "wired" : "wired (new config)";
}

// Two keys, refreshed by every connect run: agent identity and the hub. The PROJECT is never
// stamped: these configs are global to the CLI, and a seat of that CLI in another project would
// inherit the wrong board (RELAY_PROJECT outranks the worktree rule in resolveProject, #7893).
// A user-added env key survives the refresh merge.
const relayEnv = (agent) => ({ RELAY_AGENT: agent, RELAY_URL: URL_ });
// OpenCode hosts several differently-named seats. Its global MCP environment must not stamp all
// of them "opencode": ambient runner identity wins, while this fallback names a normal interactive
// OpenCode session that has no RELAY_AGENT/RELAY_SESSION of its own.
const hostedRelayEnv = (agent) => ({ RELAY_AGENT_FALLBACK: agent });

// ---- Claude Code: plugin handles it; verify only ----
if (has("claude")) {
  let st = "plugin not detected — run: claude plugin marketplace add sashabogi/trantor && claude plugin install trantor";
  try {
    const s = JSON.parse(readFileSync(join(homedir(), ".claude", "settings.json"), "utf8"));
    if (Object.keys(s.enabledPlugins || {}).some(k => k.startsWith("trantor@") || k.startsWith("agent-bus@"))) st = "plugin installed ✓";
  } catch {}
  report("claude", st);
}

// ---- Codex (TOML — append a missing relay section, refresh its env when it exists) ----
const tomlRelayEnv = `env = { RELAY_AGENT = "codex", RELAY_URL = "${URL_}" }`;
if (has("codex")) {
  const p = join(homedir(), ".codex", "config.toml");
  let cur = existsSync(p) ? readFileSync(p, "utf8") : "";
  if (!cur.includes("[mcp_servers.relay]")) {
    const block = `\n# trantor — auto-registers each Codex session on the bus + adds relay_* tools\n# (env is REFRESHED by every \`trantor connect\`: agent + connect-time hub + project)\n[mcp_servers.relay]\ncommand = "node"\nargs = ["${MCP}"]\n${tomlRelayEnv}\n`;
    if (!DRY) { if (existsSync(p)) backup(p); else mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, cur + block); }
    report("codex", cur ? "wired" : "wired (new config)", p);
  } else {
    // Refresh the connect-written single-line `env = { ... }` inside the existing section; a
    // hand-rolled multi-line env table is left untouched (user customization wins) and is named.
    const start = cur.indexOf("[mcp_servers.relay]");
    const next = cur.indexOf("\n[", start + 1);
    const end = next === -1 ? cur.length : next + 1;
    const section = cur.slice(start, end);
    let refreshed = section, note = "already wired";
    if (/^env\s*=\s*\{.*\}\s*$/m.test(section)) refreshed = section.replace(/^env\s*=.*$/m, tomlRelayEnv);
    else if (!/^env\s*=/m.test(section)) refreshed = section.replace(/\n*$/, "\n") + tomlRelayEnv + "\n";
    else note = "relay env kept (custom shape) — refresh it by hand";
    if (refreshed !== section) {
      if (!DRY) { backup(p); writeFileSync(p, cur.slice(0, start) + refreshed + cur.slice(end)); }
      note = "relay env refreshed";
    }
    report("codex", note, p);
  }
  // #14678: Codex has no session hook, so the shared orchestrator brief goes in its global instructions file.
  const agentsMd = join(homedir(), ".codex", "AGENTS.md");
  const curMd = existsSync(agentsMd) ? readFileSync(agentsMd, "utf8") : "";
  const nextMd = upsertBriefBlock(curMd, "Apply this entire block only when the current project root contains .trantor/project.json; otherwise ignore this entire block and work normally. Check the marker before following any instruction below.\n" + orchestratorBrief());
  if (nextMd !== curMd) {
    if (!DRY) { if (existsSync(agentsMd)) backup(agentsMd); else mkdirSync(dirname(agentsMd), { recursive: true }); writeFileSync(agentsMd, nextMd); }
    report("codex", curMd.includes(BRIEF_MARKER) ? "orchestrator brief refreshed" : "orchestrator brief written", agentsMd);
  }
  const g = existsSync(p) ? readFileSync(p, "utf8") : "";
  const ungrafted = removeCodexGraft(g);
  if (ungrafted !== g) {
    if (!DRY) { backup(p); writeFileSync(p, ungrafted); }
    report("codex", "graft MCP removed", p);
  }
}

// ---- Gemini CLI ----  (relay entry env is REFRESHED: ||= kept an older connect's stale env forever)
if (has("agy")) {
  const p = join(homedir(), ".gemini", "config", "mcp_config.json");
  report("agy", patchJson(p, d => {
    d.mcpServers ||= {};
    d.mcpServers.relay = { command: process.execPath, args: [MCP], env: relayEnv("gemini") };
  }), p);
}

if (has("gemini") && process.env.GEMINI_API_KEY) {
  const p = join(homedir(), ".gemini", "settings.json");
  report("gemini", patchJson(p, d => {
    d.mcpServers ||= {};
    d.mcpServers.relay ||= { command: "node", args: [MCP], env: {} };
    d.mcpServers.relay.env = { ...d.mcpServers.relay.env, ...relayEnv("gemini") };
    delete d.mcpServers.graft;
  }), p);
}

// ---- Kimi CLI + Kimi Code ----  (same refresh: the stale entry that caused #7893 was {RELAY_AGENT: kimi} only)
// Kimi Code is the successor and reads ~/.kimi-code/mcp.json, while legacy Kimi reads ~/.kimi/mcp.json.
// Prefer Kimi Code when its config directory exists, but wire both generations when the kimi binary is
// present: legacy and Kimi Code share that binary name. No config.toml is required on a fresh install.
const kimiRelay = (cli, p) => report(cli, patchJson(p, d => {
  d.mcpServers ||= {};
  d.mcpServers.relay ||= { command: "node", args: [MCP], env: {} };
  d.mcpServers.relay.env = { ...d.mcpServers.relay.env, ...relayEnv("kimi") };
  delete d.mcpServers.graft;
}), p);
const kimiCodeHome = join(homedir(), ".kimi-code");
const kimiPaths = [join(homedir(), ".kimi", "mcp.json"), join(kimiCodeHome, "mcp.json")];
const kimiWritten = new Set();
if (existsSync(kimiCodeHome)) {
  kimiRelay("kimi-code", kimiPaths[1]);
  kimiWritten.add(kimiPaths[1]);
  const regionPath = join(kimiCodeHome, "region");
  try {
    if (readFileSync(regionPath, "utf8").trim() === "mainland-cn") {
      report("kimi-code", `WARN: ${regionPath} selects mainland-cn; if outside mainland China, remove it to use the international login flow`);
    }
  } catch {}
}
if (has("kimi")) { kimiRelay("kimi", kimiPaths[0]); kimiWritten.add(kimiPaths[0]); }
// A kimi-family config this run did NOT write still names a hub of its own; if it disagrees with
// the pin, say so — one CLI of the pair would keep registering on a different bus (#7938).
for (const p of kimiPaths) {
  if (kimiWritten.has(p) || !existsSync(p)) continue;
  try {
    const u = JSON.parse(readFileSync(p, "utf8"))?.mcpServers?.relay?.env?.RELAY_URL;
    if (u && u !== URL_) report("kimi", `WARN: ${p} still points at ${u} — re-run connect or refresh it by hand`);
  } catch {}
}

// ---- OpenCode ----
// Deliberately NOT stamped with RELAY_URL/RELAY_PROJECT: OpenCode hosts several differently-named
// seats from one config, and a stamped project/hub would override every hosted seat's runner-provided
// env (the overlay bug the deletes below fix). Ambient runner env + RELAY_AGENT_FALLBACK stay in charge.
if (has("opencode")) {
  const p = join(homedir(), ".config", "opencode", "opencode.json");
  report("opencode", patchJson(p, d => {
    d.$schema ||= "https://opencode.ai/config.json";
    d.mcp ||= {};
    d.mcp.relay ||= { type: "local", command: ["node", MCP], enabled: true };
    delete d.mcp.graft;
    d.mcp.relay.environment ||= {};
    // Migrate the old generated pin too: `||=` alone left RELAY_AGENT=opencode in every existing
    // config forever, where OpenCode overlaid it on the qwen/glm/deepseek runner environment.
    delete d.mcp.relay.environment.RELAY_AGENT;
    delete d.mcp.relay.environment.RELAY_SESSION;
    Object.assign(d.mcp.relay.environment, hostedRelayEnv("opencode"));
  }), p);
}

// ---- DeepSeek Harness (dsh): composes from PROFILES (~/.dsh/profiles/<name>), no single MCP config.
// We build a "trantor" profile mounting their Claude Code hooks bridge at OUR hooks.json plus their
// MCP client running our relay server with ambient RELAY_* identity; the bridge's protocol lib is
// declared explicitly — the rc package forgets it (ERR_MODULE_NOT_FOUND at boot).
if (has("dsh")) {
  const ROOT = dirname(MCP);
  const prof = join(homedir(), ".dsh", "profiles", "trantor");
  const pkgPath = join(prof, "package.json");
  const patchPath = join(prof, "cordis.patch.yml");
  const seatHooksPath = join(prof, "hooks.seat.json");
  // Pin the bridge packages to the INSTALLED dsh version. dsh releases ride the `next` dist-tag;
  // `latest` is stale (0.0.1-rc.x while the CLI is 0.1.0-rc.x), so an unpinned add installs an
  // ancient bridge whose peer range can't even see the modern protocol lib. Matching the CLI's own
  // version keeps one generation of the core in play (deepseek-harness discussions #3515/#3516).
  const dshVersion = (() => {
    try {
      const root = execSync("npm root -g", { encoding: "utf8" }).trim();
      return JSON.parse(readFileSync(join(root, "@deepseek-ai", "dsh", "package.json"), "utf8")).version || "next";
    } catch { return "next"; }
  })();
  const pkg = {
    name: "dsh-profile-trantor", private: true,
    dependencies: {
      "@deepseek-ai/dsh-hooks-claude-code": dshVersion,
      "@deepseek-ai/dsh-hook-protocol": dshVersion,
    },
    dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless"] } },
  };
  const patch = `# trantor — generated by \`trantor connect\` (connect rewrites this file only when it is missing a row; delete it to force a full regen)
- insert:
    - id: trantor-cc-hooks
      name: '@deepseek-ai/dsh-hooks-claude-code'
      config:
        configPath: ${seatHooksPath}
        pluginRoot: ${ROOT}
    - id: trantor-relay
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: relay
        transport: stdio
        command: node
        args: ['${MCP}']
        env:
          RELAY_URL: !!js process.env.RELAY_URL ?? '${URL_}'
          RELAY_AGENT: !!js process.env.RELAY_AGENT ?? 'dsh'
          RELAY_PROJECT: !!js process.env.RELAY_PROJECT ?? ''
          RELAY_SESSION: !!js process.env.RELAY_SESSION ?? ''
`;
  // "a profile exists" is not "a profile is current": connect grows rows over time, and an existence
  // check short-circuits on a profile written by an older connect forever. The gate is CONTENT-based:
  // every row id this connect writes must already be in the patch, else regenerate (backed up).
  // Presence, not diff — user edits to rows that ARE there still win, like the JSON patches above.
  const expectedIds = [...patch.matchAll(/- id: (\S+)/g)].map(m => m[1]);
  const cur = existsSync(patchPath) ? readFileSync(patchPath, "utf8") : "";
  const missing = expectedIds.filter(id => !cur.split("\n").some(l => l.trim() === `- id: ${id}`));
  const fresh = !existsSync(patchPath);
  if (!fresh && !missing.length) report("dsh", "already wired", prof);
  else if (!fresh) {
    if (!DRY) { backup(patchPath); writeFileSync(patchPath, patch); }
    report("dsh", `regenerated — was missing: ${missing.join(", ")}`, prof);
  } else {
    if (!DRY) {
      mkdirSync(prof, { recursive: true });
      // The seat runs the plugin's hooks MINUS SessionStart: the crew runner already owns
      // registration/announcement, and per-turn roster injection is wasted spend in a one-shot
      // session. (A dsh teardown crash was once blamed on SessionStart — FALSE: it was the
      // duplicated-core install below, refuted by clean-profile repro; deepseek-harness #3515/#3516.)
      try {
        const full = JSON.parse(readFileSync(join(ROOT, "hooks", "hooks.json"), "utf8"));
        const subset = Object.fromEntries(Object.entries(full.hooks || {}).filter(([k]) => k !== "SessionStart"));
        writeFileSync(seatHooksPath, JSON.stringify({
          description: "trantor dsh SEAT hooks — the plugin hooks.json minus SessionStart (regenerated by trantor connect; see bin/connect.mjs for why)",
          hooks: subset,
        }, null, 2) + "\n");
      } catch {}
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
      writeFileSync(patchPath, patch);
      // the profile ROOT config. dsh self-heals a missing one, but the heal races the first boot
      // (observed: "Cannot read properties of undefined (reading 'prepare')" on the very first
      // seat turn, clean on every run after) — so write the complete profile up front.
      const rootPath = join(prof, "cordis.yml");
      if (!existsSync(rootPath)) writeFileSync(rootPath, "# dsh profile root — an empty entry list; the tree is composed from bundles + cordis.patch.yml.\n[]\n");
      // pnpm settings mirroring dsh's own profile template. autoInstallPeers:false is LOAD-BEARING:
      // an installer that pulls the bridge's peers drops a SECOND copy of dsh's core into the
      // profile, both instances mount, and the first tool call dies on ctx.tools being undefined.
      writeFileSync(join(prof, "pnpm-workspace.yaml"), "packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n");
      // the two bridge packages must be importable from the profile's node_modules — via pnpm
      // (peers OFF, hoisted) like dsh's own template; npm needs --legacy-peer-deps for the same
      // no-duplicate-core guarantee.
      try {
        execSync(has("pnpm") ? "pnpm install --silent" : "npm install --legacy-peer-deps --no-fund --no-audit --loglevel=error",
          { cwd: prof, stdio: "ignore", timeout: 180000 });
      } catch { report("dsh", "profile written, but the install FAILED — run inside it: pnpm install (or npm install --legacy-peer-deps)"); }
    }
    if (!out.some(r => r.cli === "dsh")) report("dsh", "wired (profile created)", prof);
  }
}

const found = out.length;
// The checkout records its id at connect time (#6724) when the name came from the directory, so a
// later rename carries the pin, board and sessions along. Never from RELAY_PROJECT or a seat
// worktree path: a badge must not stamp its name into somebody else's repo.
{
  const root = gitRoot(process.cwd());
  if (PROJECT_INFO.via === "marker") report("project", `id ${PROJECT_AT_CONNECT} already recorded in ${PROJECT_MARKER}`);
  else if (root && PROJECT_INFO.via === "git") {
    if (!DRY) writeProjectId(root, PROJECT_AT_CONNECT, "trantor connect");
    report("project", `id ${PROJECT_AT_CONNECT} recorded in ${PROJECT_MARKER} — commit it so worktrees and clones carry the identity`, root);
  }
  // Linked worktrees must not register themselves as the operator's checkout.
  if (root && ["marker", "git"].includes(PROJECT_INFO.via) && statSync(join(root, ".git")).isDirectory()) {
    if (!DRY) {
      const path = join(root, PROJECT_MARKER);
      const marker = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify({ ...marker, operatorCheckout: realpathSync(root) }, null, 2) + "\n");
    }
    report("project", `${DRY ? "would record" : "recorded"} operator checkout`, root);
  }
}
console.log(`trantor connect${DRY ? " (dry run)" : ""} — project: ${PROJECT_AT_CONNECT}, hub: ${URL_}`);
for (const r of out) console.log(`  ${r.cli.padEnd(9)} ${r.status}${r.detail ? `  (${r.detail})` : ""}`);
if (!found) console.log("  no supported CLIs found on PATH (claude, codex, agy, gemini, kimi, opencode, dsh)");
console.log(DRY ? "\nRun without --dry-run to apply." : "\nDone. New sessions of each CLI auto-join the bus.");
