#!/usr/bin/env node
// #15738: the rules every crew seat reads must not carry card numbers. GLM read "work your newest
// one (#7763)" as its assignment and idled on a card that does not exist.
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}`); } };

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../bin/crew-runner.mjs"), "utf8");
const start = src.indexOf("const RULES = process.env.RUNNER_RULES || `");
const body = start < 0 ? "" : src.slice(start, src.indexOf("`;\n", start));
ok("the default RULES text is found", body.length > 500);
const ids = body.match(/#\d{3,}/g) || [];
ok(`the RULES text names no card (found: ${ids.join(", ") || "none"})`, ids.length === 0);
ok("it still tells a seat to work its newest assigned card", /work your newest one\./.test(body));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
