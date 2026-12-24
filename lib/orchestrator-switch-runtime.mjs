import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createConnection } from "node:net";
import { signedPost } from "../hooks/lib/api.mjs";
import { releaseHandoffClaim } from "../hooks/lib/handoff-claims.mjs";
import { foregroundPid, orchPane, takeoverKickoff, kickoffVerdict } from "../bin/baton-pane.mjs";
import { orchestratorAdapter, orchestratorIdentityEnv, orchestratorReadiness,
  readOrchestratorChoice, readOrchestratorSession, saveOrchestratorChoice } from "./orchestrator-agents.mjs";
import { atTurnBoundary, SWITCH_DEADLINES } from "./orchestrator-switch.mjs";
import { helpersAtWork } from "./helper-watch.mjs";
import { startedAt } from "./helper-host.mjs";
import { launchArrived } from "./open-lock.mjs";

const execute = promisify(execFile);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; } };

function claudeTurnStarted(record) {
  const claim = record?.claim;
  if (!claim?.transcript_path) return false;
  let body;
  try { body = readFileSync(claim.transcript_path).subarray(claim.transcriptBytes || 0).toString("utf8"); }
  catch { return false; }
  return body.split("\n").some(line => {
    let row;
    try { row = JSON.parse(line); } catch { return false; }
    return row?.type === "assistant" && !row.isSidechain && !!row.message?.content?.length;
  });
}

function prompt(socketPath, pane, agent, file) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("Kickoff socket timeout")); }, 30_000);
    let body = "";
    socket.on("connect", () => socket.write(JSON.stringify({ id: "trantor:switch", method: "agent.prompt",
      params: { target: pane, text: takeoverKickoff(agent, { switchHandoff: file }), wait: { until: ["working", "blocked"], timeout_ms: 10_000 } } }) + "\n"));
    socket.on("data", data => { body += data; if (body.includes("\n")) { socket.destroy(); resolve(kickoffVerdict(body.split("\n")[0])); } });
    socket.on("error", reject);
    socket.on("close", () => { clearTimeout(timer); if (!body.includes("\n")) reject(new Error("Kickoff socket closed without response")); });
  });
}

export function switchRuntime(ctx, { deadlines = {
  boundary: Number(ctx.env.TRANTOR_SWITCH_BOUNDARY_MS) || SWITCH_DEADLINES.boundary,
  recap: Number(ctx.env.TRANTOR_SWITCH_RECAP_MS) || SWITCH_DEADLINES.recap,
  cadence: Number(ctx.env.TRANTOR_SWITCH_CADENCE_MS) || SWITCH_DEADLINES.cadence,
}, output = event => console.log(JSON.stringify(event)) } = {}) {
  const bus = ctx.env.AGENT_BUS_DIR || ctx.env.RELAY_DATA_DIR || join(ctx.home, ".agent-bus");
  const identity = orchestratorIdentityEnv(ctx);
  const env = { ...ctx.env, ...identity, TRANTOR_SWITCH_FRESH: "1" };
  const pane = () => {
    const id = orchPane(readFileSync(join(bus, "crew-windows.txt"), "utf8"), ctx.project);
    if (!id) throw new Error(`No orchestrator pane recorded for ${ctx.project}`);
    return id;
  };
  const run = async (command, args, timeout = 15_000) => {
    const result = await execute(command, args, { cwd: ctx.dir, env, timeout, maxBuffer: 8 * 1024 * 1024 });
    return result.stdout.trim();
  };
  const herdr = async args => JSON.parse(await run("herdr", args));
  const getAgent = async () => {
    try { return (await herdr(["agent", "get", pane()]))?.result?.agent; }
    catch (error) {
      for (const output of [error.stdout, error.stderr]) {
        let response;
        try { response = JSON.parse(output); } catch { continue; }
        if (response?.error?.code === "agent_not_found") return null;
      }
      throw error;
    }
  };
  const post = async (path, payload) => {
    const result = await signedPost(path, payload, { session: identity.RELAY_SESSION, project: ctx.project });
    if (!result.ok) throw new Error(`${path}: ${result.json?.error || result.error || result.status || "hub unavailable"}`);
  };
  const status = async () => (await getAgent())?.agent_status || null;
  // a blocked successor is sitting on a modal or prompt; herdr's evidence names it
  const explainBlocked = async state => {
    if (state !== "blocked") return "";
    try { return `: ${(await run("herdr", ["agent", "explain", pane()])).split("\n").find(l => l.startsWith("evidence:"))?.slice(0, 200) || ""}`; }
    catch { return ""; }
  };
  return {
    lockDirectory: join(bus, "switches"), deadlines, now: Date.now, sleep: () => sleep(deadlines.cadence), status,
    previous() {
      const session = readOrchestratorSession(ctx);
      if (!session?.id) throw new Error("No recorded predecessor conversation");
      const choice = readOrchestratorChoice(ctx);
      return { ...session, model: choice.agent === session.agent ? choice.model || "" : "",
        transcriptPath: session.transcriptPath || orchestratorAdapter(session.agent).transcript(ctx, session.id) };
    },
    async helpersAtWork(previous) {
      if (previous.agent !== "claude") return [];
      const pid = foregroundPid((await herdr(["pane", "process-info", "--pane", pane()]))?.result?.process_info);
      return pid ? helpersAtWork(previous.transcriptPath, startedAt(pid)).working.map(helper => helper.name) : [];
    },
    async progress(event) {
      output(event);
      await post("/orchestrator/switch-progress", event);
    },
    async writeHandoff(previous, reason) {
      const result = await run(process.execPath, [join(ctx.root, "bin/switch-handoff.mjs"),
        JSON.stringify({ project: ctx.project, dir: ctx.dir, previous, reason })], 120_000);
      return JSON.parse(result.split("\n").at(-1)).file;
    },
    fence: retirementId => post("/instance/supersede", { name: identity.RELAY_SESSION, permanent: true, retirementId }),
    unfence: retirementId => post("/instance/unretire", { name: identity.RELAY_SESSION, retirementId }),
    async stop() {
      const info = (await herdr(["pane", "process-info", "--pane", pane()]))?.result?.process_info;
      if (!info) throw new Error("Cannot read orchestrator process info");
      const pid = foregroundPid(info);
      if (pid && alive(pid)) {
        process.kill(pid, "SIGTERM");
        const until = Date.now() + 5000;
        while (alive(pid) && Date.now() < until) await sleep(100);
        if (alive(pid)) process.kill(pid, "SIGKILL");
        launchArrived(ctx.project, bus);
      }
      const until = Date.now() + 10_000;
      while (await getAgent()) {
        if (Date.now() >= until) throw new Error("Predecessor agent registry did not clear");
        await sleep(200);
      }
    },
    ready: agent => orchestratorReadiness(agent, { ...ctx, env }),
    open: choice => run(process.execPath, [join(ctx.root, "bin/crew.mjs"), "open", ctx.project,
      "--agent", choice.agent, ...(choice.model ? ["--model", choice.model] : [])], 120_000),
    async kickoff(agent, receipt = () => ({}), file = "") {
      const until = Date.now() + deadlines.recap;
      let last;
      while (true) {
        last = await status();
        const { claimed, recapped, record } = receipt();
        // Claude's SessionStart hook claims before any turn. An idle claim still needs a prompt.
        if (recapped || (claimed && (agent !== "claude" || (last === "working" && claudeTurnStarted(record))))) return;
        if (atTurnBoundary(last)) break;
        if (Date.now() >= until) throw new Error(`Successor did not become ready before deadline (herdr: ${last || "no agent"}${await explainBlocked(last)})`);
        await sleep(deadlines.cadence);
      }
      const verdict = await prompt(env.HERDR_SOCKET_PATH || join(ctx.home, ".config/herdr/herdr.sock"), pane(), agent, file);
      if (!["agent_prompted", "sent, not yet picked up"].includes(verdict)) throw new Error(`Kickoff failed: ${verdict}`);
    },
    releaseHandoff(file) {
      if (!releaseHandoffClaim(file)) throw new Error("Could not release failed successor's handoff claim");
    },
    save: choice => saveOrchestratorChoice(ctx, choice),
  };
}
