#!/usr/bin/env node
// trantor seat-why <agent> [--json] — explain why a crew seat is (not) working, straight from
// the hub for remote seats, with local ~/.agent-bus evidence as the offline fallback.
import { seatWhyWithHub } from "../lib/seat-why-hub.mjs";
import { fmtSpend, dur } from "../lib/seat-why.mjs";
import { resolveProject } from "../lib/project.mjs";

const args = process.argv.slice(2);
const agent = args.find(a => !a.startsWith("--"));
const asJson = args.includes("--json");
const projIdx = args.indexOf("--project");
const project = projIdx !== -1 && args[projIdx + 1]
  ? args[projIdx + 1]
  : process.env.RELAY_PROJECT || resolveProject(process.cwd());

if (!agent) {
  console.error("usage: trantor seat-why <agent> [--json] [--project <name>]");
  process.exit(2);
}

const out = await seatWhyWithHub(project, agent);
if (asJson) {
  console.log(JSON.stringify({ agent, project, ...out }, null, 2));
} else {
  console.log(`seat ${agent}:${project} -> ${out.state}`);
  // #7749: the live phase line — what the seat is doing NOW and for how long, from the
  // turn-state file, not inferred from the last ledger row.
  if (out.turnState?.phase) {
    const t = out.turnState;
    console.log(`turn:   ${t.phase} for ${dur(Date.now() - t.since)} (turn ${t.turn}${t.card ? `, card #${t.card}` : ""})`);
  }
  console.log(`why:    ${out.why}`);
  console.log(`today:  ${out.today ? fmtSpend(out.today) : "not available from remote runner"}`);
  console.log(`advice: ${out.advice}`);
}
