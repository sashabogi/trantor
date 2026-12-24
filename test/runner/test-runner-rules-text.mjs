#!/usr/bin/env node
// #15738: the rules every crew seat reads must not carry card numbers. GLM read "work your newest
// one (#7763)" as its assignment and idled on a card that does not exist.
import { seatRules } from "../../bin/crew-payload.mjs";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}`); } };

const body = seatRules({ session: "codex-2:demo", turnDir: "/srv/seats/demo/codex-2", proj: "demo" });
ok("the default RULES text is found", body.length > 500);
const ids = body.match(/#\d{3,}/g) || [];
ok(`the RULES text names no card (found: ${ids.join(", ") || "none"})`, ids.length === 0);
// HOLLOW is the mark the board puts on a note; the others are abbreviations. Nothing else is shouted (#15781).
const shouted = (body.match(/\b[A-Z]{3,}\b/g) || []).filter(word => !["HOLLOW", "HEAD", "WIP"].includes(word));
ok(`no shouted words (found: ${shouted.join(", ") || "none"})`, shouted.length === 0);
ok("it still tells a seat to work its newest assigned card", /work your newest one\./.test(body));

// #17855: the rules ride on every turn, so they stay under half of the 3,945 characters they once were,
// and shortening them must never cost a boundary.
ok(`the rules stay under 1,973 characters (${body.length})`, body.length < 1973);
for (const [what, re] of [
  ["evidence: the note names the sha it was verified at", /`verified at <sha>`/],
  ["the seat never closes its own card", /then stop: you never close your own card to done/],
  ["only the orchestrator merges", /never create branches, merge or push to main/],
  ["no live surfaces", /Leave the installed app, production, provider logins and `trantor up\/down\/open\/swap` alone/],
  ["no unbounded processes", /with a timeout[\s\S]*If you start containers or servers, stop them before moving your card to testing and name them in the note/],
  ["no full suite from a seat", /never the full suite/],
  ["no secrets", /No keys or tokens in messages, cards or commits/],
  ["one project", /act only in demo; another project needs the operator's `trantor policy link`/],
  ["ask instead of inventing", /never invent a missing fact: relay_ask/],
  ["scratch stays out of ~/.agent-bus", /never ~\/\.agent-bus/],
]) ok(`boundary kept: ${what}`, re.test(body));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
