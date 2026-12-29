// What this machine checks before it starts a seat. A refusal here means no seat was started.
import { checkAgentCliLaunch, claudeAsRootProblem } from "../../lib/agent-cli-compatibility.mjs";
import { seatCliProblem } from "../../lib/agent-preferences.mjs";
import { formatAlternativeHint, localProviderIssue, remoteAlternatives } from "../../lib/capacity-inventory.mjs";
import { fetchHubCapacity, fetchKimiSignedInMachines, kimiMachinesFromCapacity, kimiSignedOutMessage, localMachineIds, readKimiAuth } from "../../lib/kimi-auth.mjs";
import { readConfig } from "../../lib/project.mjs";
import { commandExists } from "./core.mjs";

const refusesSignedOut = ctx => ctx.env.TRANTOR_UP_REFUSE_SIGNED_OUT === "1";

async function checkKimi(ctx, specs, capacity, localNames) {
  const kimi = readKimiAuth(ctx.home);
  if (kimi.signedIn) { console.log(`[crew] kimi: signed in (${kimi.artifact})`); return; }
  if (refusesSignedOut(ctx)) throw new Error("kimi is signed out on this machine");
  const kimiSpec = specs.find(spec => spec.split(":")[0] === "kimi") || "kimi";
  const machines = capacity
    ? kimiMachinesFromCapacity(capacity, { exclude: localNames })
    : await fetchKimiSignedInMachines({ home: ctx.home, env: ctx.env, project: ctx.project });
  const alternatives = remoteAlternatives(capacity, kimiSpec, { exclude: localNames });
  if (alternatives.length) console.log(formatAlternativeHint({ spec: kimiSpec, state: "signed_out", detail: "" }, alternatives));
  const err = new Error(kimiSignedOutMessage({ machines }));
  if (alternatives.length) err.alternatives = alternatives;
  throw err;
}

async function checkProvider(ctx, spec, capacity, localNames) {
  const issue = await localProviderIssue(spec, { capacity, localNames, home: ctx.home, env: ctx.env });
  if (!issue) return;
  if (issue.state === "signed_out" && refusesSignedOut(ctx)) throw new Error(`${spec} is signed out on this machine`);
  const alternatives = remoteAlternatives(capacity, spec, { exclude: localNames });
  if (alternatives.length) throw Object.assign(new Error(formatAlternativeHint(issue, alternatives)), { alternatives });
  if (issue.state === "out_of_quota") {
    const detail = issue.detail ? ` (${issue.detail})` : "";
    console.error(`[crew] ${spec} is out of quota on this machine${detail}; no other machine in hub capacity has it usable`);
  }
}

export async function checkSeatsHere(ctx, specs) {
  const agents = [...new Set(specs.map(spec => spec.split(":")[0]))];
  const missing = agents.map(agent => seatCliProblem(agent, cli => commandExists(cli, ctx.env), ctx.env)).filter(Boolean);
  if (missing.length) throw new Error(missing.join("\n"));
  checkAgentCliLaunch(agents, { env: ctx.env });
  const asRoot = claudeAsRootProblem(agents);
  if (asRoot) throw new Error(asRoot);
  const localNames = localMachineIds({ config: readConfig(), env: ctx.env, home: ctx.home });
  const capacity = await fetchHubCapacity({ hub: ctx.hub, home: ctx.home, env: ctx.env, project: ctx.project });
  if (agents.includes("kimi")) await checkKimi(ctx, specs, capacity, localNames);
  for (const spec of specs) await checkProvider(ctx, spec, capacity, localNames);
}
