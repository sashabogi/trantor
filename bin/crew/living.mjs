// The panes of a project that hold a living session no row may speak for: its leader and its helper hosts (#17989).
import { dirname } from "node:path";
import { listHosts, mutes } from "../../lib/helper-host.mjs";
import { leaderProcesses, paneOfProcess } from "../../lib/leader.mjs";
import { orchestratorSessionsPath } from "../../lib/orchestrator-agents.mjs";
import { call, parseJsonOutput } from "./core.mjs";

const herdr = ctx => args => { const result = call("herdr", args, { env: ctx.env }); return result.ok ? parseJsonOutput(result.stdout) : null; };

const busOf = ctx => (ctx.home ? dirname(orchestratorSessionsPath(ctx)) : dirname(ctx.statePath));

/** Where the project's leader is now, or "". */
export function leadingPane(ctx, project = ctx.project) {
  if (!ctx.have?.herdr) return "";
  return paneOfProcess(leaderProcesses(project, busOf(ctx), ctx.home), herdr(ctx));
}

/** { pane, what } for the leader and every helper host of the project that still lives. */
export function livingPanes(ctx, project) {
  const leader = leadingPane(ctx, project);
  const hosts = listHosts({ project, bus: busOf(ctx) }).filter(host => mutes(host) && host.pane !== leader);
  return [...(leader ? [{ pane: leader, what: "orchestrator" }] : []),
    ...hosts.map(host => ({ pane: paneOfProcess([host], herdr(ctx)) || host.pane, what: "helper host" }))];
}
