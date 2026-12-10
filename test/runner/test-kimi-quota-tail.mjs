#!/usr/bin/env node
// Synthetic provider quota text must classify as exhausted.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { classifyFailure, verdictFor } from "../../lib/classify-failure.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? "" : `\n          ${extra}`}`); cond ? pass++ : fail++; };

const FIXTURE = fileURLToPath(new URL("./fixtures/synthetic-weekly-limit.txt", import.meta.url));
const TAIL = readFileSync(FIXTURE, "utf8");

console.log("# kimi-quota-tail — the kimi 403 usage-limit death reads exhausted, never crashed (#11389)");

console.log("\n## the fixture is synthetic provider output");
{
  ok("the fixture carries the kimi death banner",
    /error: failed to run prompt: provider\.auth_error: 403 /.test(TAIL), TAIL.split("\n").at(-2) || "");
  ok("the fixture carries the explicit limit text",
    /You've reached your weekly \(7-day\) usage limit\./.test(TAIL));
  ok("the fixture carries the reset line — the verdict evidence can name it",
    /quota will reset when the current 7-day window ends/.test(TAIL));
  ok("no home path in the fixture", !/operator/.test(TAIL));
}

console.log("\n## the replay: the runner's exact classify input is the fixture tail (lastErrText = ownOut.slice(-4000))");
{
  const lastErrText = TAIL.slice(-4000);
  const { reason, matched } = classifyFailure(1, lastErrText);
  ok("classifyFailure(exit 1, tail) is exhausted", reason === "exhausted", `${reason}: ${matched}`);
  ok("the matched evidence is the limit phrase, never 'no known failure pattern'",
    /usage limit|reached your/.test(matched), matched);
  ok("never crashed", reason !== "crashed" && !/no known failure pattern/.test(matched), matched);
  const v = verdictFor(1, 1, false, lastErrText);
  // #15489: the weekly wall names its window in the verdict.
  ok("the verdict reads classified exhausted (weekly)", v.startsWith("classified exhausted (weekly) because"), v);
  ok("the verdict never says crashed or auth",
    !/crashed|classified auth\b/.test(v), v);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
