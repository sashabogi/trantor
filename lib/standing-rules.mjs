// #15450: the standing rules, the one copy of each rule an orchestrator works by. The hooks inject the
// block at every start and every N prompts, because prose said once decays with context length; the
// dispatch brief carries it for harnesses without those hooks.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const STANDING_RULES_MAX = 1500;
export const STANDING_RULES_TAG = "trantor-standing-rules";
export const DEFAULT_EVERY = 12;

export const CREW_ORDER_RULE = "Every coding agent runs as a Trantor seat, never directly. Use crew seats first, then Scrooge (relay_scrooge) for stateless one-shots, then helpers inside your own session, when that plan has quota to spare or the work needs this machine or this session. Write which one and why on the card.";

export const STANDING_RULES = [
  "Check `trantor capacity` before you build; re-read a local-only or stale view.",
  CREW_ORDER_RULE,
  "One card per contract, with files, checks and a drill. The seat commits and stops at testing; only you merge and close.",
  "Verify from the commit: run the checks and the drill yourself on the seat's sha, never on its report.",
  "Evidence before done: the card carries the command, pass counts and `verified at <sha>`.",
  "Read the board, relay_inbox or git before you call anything pending or done, or ask the operator.",
  "No unbounded processes: test runners get a worker limit and a timeout; stop servers and containers you start. Test suites, builds and headless browsers that don't need this machine: `trantor run [--get <path>] -- <command>`.",
  "Confirm the project from the badge and cwd before relay_send, relay_task_add or `trantor up`; never guess it.",
  "No keys or tokens in messages, cards or commits.",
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
