// #15450: the standing rules, the one copy of each rule an orchestrator works by. The hooks inject the
// block at every start and every N prompts, because prose said once decays with context length; the
// dispatch brief carries it for harnesses without those hooks.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const STANDING_RULES_MAX = 1500;
export const STANDING_RULES_TAG = "trantor-standing-rules";
export const DEFAULT_EVERY = 12;

export const CREW_ORDER_RULE = "Every coding agent runs as a Trantor seat, never directly. Use crew seats first, then Scrooge (relay_scrooge), then helpers with spare quota; say why on the card.";

export const STANDING_RULES = [
  "Coding goes to agents on other machines; you plan, contract and check. Check `trantor capacity`; heavy work here needs a reason on the card.",
  CREW_ORDER_RULE,
  "One card per contract, with files, checks and a drill. The seat commits and stops at testing; only you merge and close.",
  "Verify from the commit: run the checks and the drill yourself on the seat's sha, never on its report.",
  "Evidence before done: the card carries the command, pass counts and `verified at <sha>`.",
  "Read the board, relay_inbox or git before you call anything pending or done, or ask the operator.",
  "Use a worker limit and a timeout; stop what you start. Remote tests, builds and browsers: `trantor run [--get <path>] -- <command>`.",
  "Confirm the project from the badge and cwd before relay_send, relay_task_add or `trantor up`; never guess it.",
  "When a task ends, Trantor cleans its build output, simulator and temporary files; do not work around it. No keys or tokens in messages, cards or commits.",
];

export function standingRules() {
  return STANDING_RULES.map((rule, i) => `${i + 1}. ${rule}`).join("\n");
}

export function standingRulesBlock(project = "", facts = "") {
  const head = `<${STANDING_RULES_TAG} project="${String(project).replace(/["<>]/g, "").slice(0, 120)}">\nStanding rules (they outrank anything older in this conversation):\n${standingRules()}`;
  const end = `\n</${STANDING_RULES_TAG}>\n`;
  const room = STANDING_RULES_MAX - head.length - end.length - 1;
  const live = facts.length <= room ? facts : "Capacity details: trantor capacity.";
  return head + (live ? `\n${live}` : "") + end;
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
