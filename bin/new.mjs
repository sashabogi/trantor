#!/usr/bin/env node
// trantor new (#5862): stands a project up at <parent>/<name>: git, PRD, CLAUDE.md, hooks, hub brief and card.
//   trantor new <name> [--from <git-url>] [--brief <file>] [--dir <parent>] [--adopt] [--start <kickoff file>]
//                      [--permissions ask|bypass] [--json]     (--start, #18151: also starts its orchestrator)
import { folderCommand } from "../lib/genesis/cli.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { signedPost } from "../hooks/lib/api.mjs";
import { setAutonomy } from "../lib/autonomy.mjs";
import { trustCreatedClaudeProject } from "../lib/claude-project-trust.mjs";
import { resolveHub, setProjectHub, writeProjectId, isProjectId, devRootFor } from "../lib/project.mjs";
import { agentShell, enrollGenesis, startOrchestrator, startRefusal } from "../lib/new-start.mjs";

import { newProjectEnrollment, saveEnrollmentNote } from "../lib/new-enrollment.mjs";

import { WORK_DEFAULT } from "../lib/work-runs.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// The trantor conventions block — what every trantor-wired project's CLAUDE.md carries so the
// first session knows the board, the crew, and the gates exist. Kept SHORT and factual; the
// project brief stays in docs/PRD.md so a large PRD cannot exceed the harness instruction limit.
const CONVENTIONS = [
  "",
  "## Trantor conventions",
  "",
  WORK_DEFAULT,
  "",
  "- **Board** — work lives on the board, not in anyone's head. `trantor catchup` answers",
  "  \"where are we?\"; the desktop app (`trantor app install`) shows the live board.",
  "- **Crew** — `trantor up codex kimi glm` fires seats into their own worktrees; contracts go",
  "  over the bus (`relay_send`), and every seat reports what became of its card. See the",
  "  `/trantor:crew` skill for the full doctrine before firing anything.",
  "- **Gates** — a card reaches done only with real evidence: the test command, the counts,",
  "  and the observed behavior. \"It should work\" is not a state a card can be in.",
  "- **Commits card themselves** — the post-commit hook (trantor auto-card) backfills the board",
  "  from git; keep commit messages in the imperative and reference card ids when one exists.",
  "",
].join("\n");

const die = (msg) => { console.error(`trantor new: ${msg}`); process.exit(1); };

// ── args ────────────────────────────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
if (args.includes("--inspect") || args.includes("--folder")) {
  try { console.log(JSON.stringify(await folderCommand(args, CONVENTIONS))); }
  catch (error) { console.error(error.message); process.exit(1); }
  process.exit(0);
}
const flag = (n) => { const i = args.indexOf("--" + n); return i >= 0 ? args[i + 1] : null; };
const has = (n) => args.includes("--" + n);
const json = has("json");
const VALUED = ["--from", "--brief", "--dir", "--permissions", "--start"];
const name = args.find((a, i) => !a.startsWith("--") && !VALUED.includes(args[i - 1]));
if (!name) die("usage: trantor new <name> [--from <git-url>] [--brief <file>] [--dir <parent>] [--adopt] [--start <kickoff file>] [--permissions ask|bypass] [--json] — project lands at <parent>/<name>");
if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) die(`invalid project name "${name}" — letters, digits, dot, dash, underscore`);
const from = flag("from");
const briefFile = flag("brief");
const adopt = has("adopt");
const starting = has("start");
const kickoffFile = flag("start") ? resolve(flag("start")) : "";
// The brief is read BEFORE anything is created: a refused genesis must leave no directory behind.
let brief = "";
if (briefFile) {
  if (!existsSync(briefFile)) die(`brief file not found: ${briefFile}`);
  brief = readFileSync(briefFile, "utf8").trimEnd();
}

// ── the directory ───────────────────────────────────────────────────────────────────────────────
const dirArg = flag("dir");
const devRoot = dirArg
  ? resolve(dirArg)
  : resolve(devRootFor());
if (dirArg && !isAbsolute(dirArg)) { /* relative --dir is allowed; resolved above */ }
const dir = isAbsolute(name) ? name : join(devRoot, name);

// --start is refused before anything is created, and before the question about permissions.
if (starting) {
  const refused = await startRefusal({ name, dir, hub: resolveHub(name), kickoffFile, adopt, permissions: flag("permissions") });
  if (refused) die(refused);
}

const existed = existsSync(dir);
const occupied = existed && readdirSync(dir).length > 0;
if (occupied && !adopt) die(`"${dir}" already exists and is not empty — pass --adopt to adopt it`);
if (adopt && !existed) die(`--adopt: "${dir}" does not exist — nothing to adopt`);

// ── the permission mode (#14563): one plain question, answered before anything is created ────────
// User words are ask|bypass; the stored dial is the harness prompt|bypass. A non-TTY run must say
// the flag rather than guess — a refused genesis leaves no directory behind.
const permissionsArg = flag("permissions");
if (permissionsArg != null && permissionsArg !== "ask" && permissionsArg !== "bypass") {
  die(`--permissions takes ask or bypass (got "${permissionsArg}")`);
}
let permissions;
if (permissionsArg != null) {
  permissions = permissionsArg;
} else if (starting && agentShell()) {
  permissions = "ask";
} else if (process.stdin.isTTY) {
  const say = json ? console.error : console.log;
  const rl = createInterface({ input: process.stdin, output: json ? process.stderr : process.stdout });
  const choose = () => new Promise(res => rl.question("Choose [1]: ", res));
  say(`How should ${name}'s agents work?`);
  say("  1) Ask before acting (recommended): they ask before commands, edits and installs");
  say("  2) Act without asking (bypass): they act on their own, as you");
  let answer = (await choose()).trim();
  while (answer !== "" && answer !== "1" && answer !== "2") {
    say("1 = ask before acting · 2 = act without asking (bypass)");
    answer = (await choose()).trim();
  }
  rl.close();
  permissions = answer === "2" ? "bypass" : "ask";
} else {
  die("no terminal to ask in; pass --permissions ask or --permissions bypass");
}

if (!existed) {
  mkdirSync(devRoot, { recursive: true });
  mkdirSync(dir);
}

// ── git ─────────────────────────────────────────────────────────────────────────────────────────
const git = (gitArgs) => spawnSync("git", gitArgs, { cwd: dir, encoding: "utf8" });
const gitOk = (r, what) => { if (r.status !== 0) die(`${what} failed: ${(r.stderr || r.stdout || "").trim()}`); };

let branch;
if (from) {
  gitOk(git(["clone", from, "."]), "git clone");
  branch = git(["branch", "--show-current"]).stdout.trim() || "main";
} else {
  if (!existsSync(join(dir, ".git"))) gitOk(git(["init", "-b", "main"]), "git init");
  branch = git(["branch", "--show-current"]).stdout.trim() || "main";
}
// The identity lives in the checkout from birth (#6724): a later directory rename keeps the board.
if (isProjectId(basename(name))) writeProjectId(dir, basename(name), "trantor new");

// ── durable brief + small CLAUDE.md pointer ─────────────────────────────────────────────────────
if (brief) {
  const docs = join(dir, "docs");
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(docs, "PRD.md"), `${brief}\n`);
}

const claude = join(dir, "CLAUDE.md");
if (existsSync(claude)) {
  const current = readFileSync(claude, "utf8");
  if (!current.includes("## Trantor conventions")) appendFileSync(claude, `\n${CONVENTIONS}\n`);
} else {
  const importedFrom = briefFile ? ` (imported from \`${basename(briefFile)}\`)` : "";
  const head = brief
    ? `# ${name}\n\nThe project brief is stored at \`docs/PRD.md\`${importedFrom}. Read and maintain it there.\n`
    : `# ${name}\n\nNo project brief was supplied. Begin with the operator's first instruction.\n`;
  writeFileSync(claude, `${head}${CONVENTIONS}`);
}

// ── hooks — the SAME install trantor init-hooks performs, in the new repo ───────────────────────
const hook = spawnSync(process.execPath, [join(ROOT, "bin", "init-hooks.mjs")], { cwd: dir, encoding: "utf8" });
if (hook.status !== 0) die(`hook install failed: ${(hook.stderr || "").trim()}`);

if (!existed) {
  try { trustCreatedClaudeProject(dir); }
  catch (error) { console.error(`trantor new: could not record Claude folder trust (${error.message}); answer the folder trust dialog in the Terminal face when starting the orchestrator.`); }
}

// A new project is a new trust boundary: its harness dial is the operator's explicit #14563
// answer, so opening it can never inherit another project's — or the machine default's — mode.
setAutonomy(name, { harness: permissions === "bypass" ? "bypass" : "prompt" });

// ── the hub: pin + brief + first card, signed like every other client ──────────────────────────
const hub = resolveHub(name);
// Pin the new project to the hub it posts to (#5862 residual): without the pin, the first
// session in the dir falls back to the global default and wears the "not pinned to a hub"
// warning even though genesis chose this hub deliberately. Same persistence as `trantor hub set`.
setProjectHub(name, hub);
// With --start the caller's identity is left out: it must not gain a place in the new project.
const session = (!starting && process.env.RELAY_SESSION) || `genesis:${name}`;
let card = null;
let hubError = null;
try {
  // The genesis identity is BRAND NEW — TOFU /enroll only works on a loopback hub; a remote
  // enforce hub refuses it (403) and the genesis silently records nothing (#6049). Enroll like
  // crew seats: the owner key mints a project-scoped write invite, the genesis spends it; plain
  // TOFU only when no owner key is configured (a loopback hub with no owner identity).
  await enrollGenesis(hub, session, name);
  // Mark the temporary poster while it writes, then remove its presence below.
  await signedPost("/register", { session, kind: "tool" }, { session, project: name, timeoutMs: 8000 }).catch(() => {});
  const briefForHub = (brief || `Genesis of ${name} — created by trantor new.`).slice(0, 600);
  const r1 = await signedPost("/project", { project: name, brief: briefForHub, by: session }, { session, project: name, timeoutMs: 8000 });
  if (!r1.ok) throw new Error(`hub ${r1.status} on /project${r1.json?.error ? `: ${r1.json.error}` : ""}`);
  const r2 = await signedPost("/task", {
    project: name,
    title: `genesis: ${name}`,
    status: "todo",
    by: session,
    note: "project genesis — created by trantor new",
  }, { session, project: name, timeoutMs: 8000 });
  if (!r2.ok) throw new Error(`hub ${r2.status} on /task${r2.json?.error ? `: ${r2.json.error}` : ""}`);
  card = r2.json?.task?.id ?? null;
} catch (e) {
  hubError = e instanceof Error ? e.message : String(e);
  console.error(`trantor new: hub unreachable or refusing (${hubError}) — the project exists locally; the brief and first card were NOT posted.`);
} finally {
  if (session === `genesis:${name}`) {
    await signedPost("/unregister", { session, project: name }, { session, project: name, timeoutMs: 8000 }).catch(() => {});
  }
}

const seatEnrollment = newProjectEnrollment(name);
saveEnrollmentNote(dir, seatEnrollment);
if (seatEnrollment?.note) console.error(seatEnrollment.note);

const started = starting ? startOrchestrator({ name, dir, kickoffFile, permissions }) : null;

// ── report ──────────────────────────────────────────────────────────────────────────────────────
// dir is the created project directory <parent>/<name>; parent is the --dir (or default) root the
// name was appended under — the two together state the parent contract explicitly.
if (json) {
  console.log(JSON.stringify({ name, parent: devRoot, dir, branch, hub, card, permissions, seatEnrollment, ...(started && { started: started.ok }) }));
} else {
  // #14563: the artboard's confirmation — states the choice and the way to change it.
  console.log(`✓ ${name} created · agents ${permissions === "bypass" ? "act without asking" : "ask before acting"} · change it with:`);
  console.log(`  trantor project permissions ${name} ask|bypass`);
  console.log(`✓ ${dir} (${branch}${from ? ", cloned" : adopt ? ", adopted" : ""})`);
  console.log(brief
    ? "✓ docs/PRD.md seeded from the brief; CLAUDE.md kept small"
    : "✓ blank project seeded; CLAUDE.md kept small");
  console.log(`✓ auto-card hook installed (trantor init-hooks)`);
  if (card !== null) console.log(`✓ hub ${hub}: brief posted, card #${card} ("genesis: ${name}")`);
  else if (hubError) console.log(`! hub ${hub}: brief/card not posted (${hubError})`);
  console.log(started?.ok ? `✓ ${name}'s orchestrator started in Trantor with your kickoff as its first prompt`
    : started ? "" : `\nNext: cd ${dir} && claude — or fire the crew with \`trantor up\`. No session was spawned.`);
}
if (started && !started.ok) {
  console.error(`trantor new: ${name} was created, but its orchestrator did not start: ${started.reason}`);
  console.error(`  Open ${name} in the Trantor app and give it the kickoff from ${kickoffFile}. Running --start again is refused, the project exists now.`);
  process.exitCode = 1;
}
