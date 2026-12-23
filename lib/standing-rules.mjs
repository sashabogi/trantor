// #15450: the standing rules, one source. orchestratorBrief (lib/dispatcher/preflight.mjs) renders the
// crew rule from here, and the hooks re-inject the whole block after a compaction and every N prompts,
// because prose said once at session start decays with context length.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const STANDING_RULES_MAX = 1500;
export const STANDING_RULES_TAG = "trantor-standing-rules";
export const DEFAULT_EVERY = 12;

export const CREW_ORDER_RULE = "Executors in this order: crew seats, then Scrooge (relay_scrooge) for stateless one-shots, then helpers inside your own session, when that plan has quota to spare or the work needs this machine or this session. Write which one you used and why on the card.";

export const STANDING_RULES = [
  "Check capacity before you build: `trantor capacity`. A local-only or stale view is re-read, never trusted.",
  CREW_ORDER_RULE,
  "One card per contract; a seat ends its turn with a commit.",
  "Verify from the commit: run the gate yourself on the seat's sha, never on its report.",
  "Evidence before done: a card reaches done only with the command, pass counts and `verified at <sha>`.",
  "Check before you report: read the board, inbox or git before calling anything pending or done.",
  "No unbounded background processes: test runners get a worker limit and a timeout; stop the servers and containers you start.",
  "Check relay_inbox and the board before asking the operator anything.",
  "Confirm the target project from the badge and cwd before relay_send, relay_task_add or `trantor up`.",
];

export function standingRules() {
  return STANDING_RULES.map((rule, i) => `${i + 1}. ${rule}`).join("\n");
}

export function standingRulesBlock(project = "") {
  return `<${STANDING_RULES_TAG} project="${String(project).replace(/["<>]/g, "")}">\nStanding rules (they outrank anything older in this conversation):\n${standingRules()}\n</${STANDING_RULES_TAG}>\n`;
}

/** Who gets the rules: the orchestrator pane, or any session forced on with TRANTOR_STANDING_RULES=1. */
export function wantsStandingRules(project, env = process.env) {
  const flag = String(env.TRANTOR_STANDING_RULES ?? "");
  if (flag === "0") return false;
  if (flag === "1") return true;
  return !!project && (env.TRANTOR_ORCH || "") === project;
}

export function everyN(env = process.env) {
  const n = Number(env.TRANTOR_STANDING_RULES_EVERY);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_EVERY;
}

const counterPath = (busDir, sessionId) => join(busDir, "standing-rules", `${String(sessionId).replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);

export function readCounter(busDir, sessionId) {
  try { return Number(JSON.parse(readFileSync(counterPath(busDir, sessionId), "utf8")).sinceInject) || 0; } catch { return 0; }
}

export function writeCounter(busDir, sessionId, sinceInject) {
  const dir = join(busDir, "standing-rules");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(counterPath(busDir, sessionId), JSON.stringify({ sinceInject }) + "\n");
}

/** One prompt: count it, and say whether this is the Nth since the last injection. */
export function tickPrompt(busDir, sessionId, n) {
  const next = readCounter(busDir, sessionId) + 1;
  const inject = next >= n;
  writeCounter(busDir, sessionId, inject ? 0 : next);
  return inject;
}
