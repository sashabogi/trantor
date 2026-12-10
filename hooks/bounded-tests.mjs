#!/usr/bin/env node
// #15450 PreToolUse (Bash): a command that starts vitest, jest or playwright with no worker limit, or
// in the background with no timeout, gets a reminder as context. Never a decision: the command runs
// either way. Sub-agent input is ignored, and anything slow fails open.
import { failOpenAfter, readStdinWithin } from "./lib/fail-open.mjs";

failOpenAfter(Number(process.env.TRANTOR_TESTS_WATCHDOG_MS || 180));
const quiet = () => { process.stdout.write("{}"); process.exit(0); };

const WRAPPERS = new Set(["npx", "bunx", "pnpx", "exec", "env", "nohup", "nice", "command", "time"]);
const RUNNER_VIA = new Set(["pnpm", "yarn", "bun"]);
const WORKER_FLAGS = {
  vitest: /(^|\s)(--maxWorkers|--max-workers|--no-file-parallelism|--poolOptions\.\w+\.(singleFork|singleThread|maxForks|maxThreads)|--fileParallelism[= ]false)\b/,
  jest: /(^|\s)(--maxWorkers|--max-workers|-w|--runInBand|-i)(\s|=|$)/,
  playwright: /(^|\s)(--workers|-j)(\s|=|$)/,
};
const TIMEOUT_FLAGS = {
  vitest: /(^|\s)(--testTimeout|--test-timeout|--teardownTimeout)(\s|=)/,
  jest: /(^|\s)(--testTimeout|--test-timeout)(\s|=)/,
  playwright: /(^|\s)(--timeout|--global-timeout)(\s|=)/,
};

/** The runner a shell segment starts, or "". Leading env assignments and wrappers are skipped. */
function runnerOf(segment) {
  const words = segment.trim().split(/\s+/).filter(Boolean);
  let i = 0, timed = false;
  while (i < words.length) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || WRAPPERS.has(w) || (w === "npm" && words[i + 1] === "exec")) { i += w === "npm" ? 2 : 1; continue; }
    if (w === "timeout" || w === "gtimeout") { timed = true; i++; while (i < words.length && /^(-|\d)/.test(words[i])) i++; continue; }
    if (RUNNER_VIA.has(w) && ["vitest", "jest", "playwright"].includes(words[i + 1])) { i++; continue; }
    if (RUNNER_VIA.has(w) && words[i + 1] === "exec") { i += 2; continue; }
    break;
  }
  const base = String(words[i] || "").split("/").pop();
  if (base === "vitest" || base === "jest") return { runner: base, timed };
  if (base === "playwright" && words[i + 1] === "test") return { runner: base, timed };
  return { runner: "", timed };
}

function findings(command, { background = false, toolTimeout = false } = {}) {
  const out = [];
  for (const segment of String(command || "").split(/&&|\|\||;|\||\n/)) {
    const { runner, timed } = runnerOf(segment);
    if (!runner) continue;
    const missing = [];
    if (!WORKER_FLAGS[runner].test(segment)) missing.push("worker limit");
    const bg = background || /&\s*$/.test(segment);
    if (bg && !timed && !toolTimeout && !TIMEOUT_FLAGS[runner].test(segment)) missing.push("timeout");
    if (missing.length) out.push({ runner, missing });
  }
  return out;
}

const HINT = { vitest: "--maxWorkers=2", jest: "--maxWorkers=2", playwright: "--workers=2" };

try {
  const input = JSON.parse((await readStdinWithin(80)) || "{}");
  if (input.agent_id || input.tool_name !== "Bash") quiet();
  const ti = input.tool_input || {};
  const found = findings(ti.command, { background: ti.run_in_background === true, toolTimeout: Number(ti.timeout) > 0 });
  if (!found.length) quiet();
  const lines = found.map(f => `${f.runner} starts with no ${f.missing.join(" and no ")} (for example ${HINT[f.runner]}${f.missing.includes("timeout") ? " and `timeout 600` in front" : ""})`);
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext:
    `trantor reminder (standing rule 7: no unbounded background processes): ${lines.join("; ")}. ` +
    "An unbounded runner takes every core on a machine the crew shares and can outlive this turn: if it hangs or starves the machine, stop it and start it again with the bounds." } }));
  process.exit(0);
} catch {
  quiet();
}
