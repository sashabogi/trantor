#!/usr/bin/env node
import { isOpenCodeAgent, openCodeModel } from "../lib/orchestrator-opencode.mjs";
import { createContext } from "./crew/core.mjs";
import { resolveOrchestratorDir } from "./crew/worktrees.mjs";
import { switchOrchestrator } from "../lib/orchestrator-switch.mjs";
import { switchRuntime } from "../lib/orchestrator-switch-runtime.mjs";

const args = process.argv.slice(2);
try {
  let project, agent, runId, model = "", reason = "clicked";
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (["--agent", "--to", "--model", "--reason", "--run-id"].includes(arg)) {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new Error(`${arg} needs a value`);
      if (arg === "--agent" || arg === "--to") agent = value;
      if (arg === "--model") model = value;
      if (arg === "--reason") reason = value;
      if (arg === "--run-id") runId = value;
    } else if (arg === "--json") continue;
    else if (!project && !arg.startsWith("-")) project = arg;
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (!project || !agent) throw new Error("usage: trantor switch <project> --agent claude|codex|glm|deepseek [--model <id>]");
  const ctx = createContext("switch");
  Object.assign(ctx, resolveOrchestratorDir(ctx, project));
  if (isOpenCodeAgent(agent)) model = openCodeModel(agent, model, ctx);
  const result = await switchOrchestrator({ project, agent, model, reason, runId }, switchRuntime(ctx));
  console.log(JSON.stringify({ type: "result", ...result }));
  process.exitCode = result.ok ? 0 : 2;
} catch (error) {
  console.log(JSON.stringify({ type: "result", ok: false, reason: error.message }));
  process.exitCode = 1;
}
