import { unregisterSwapStage } from "./stage.mjs";
import { allocatePersona, updatePersona } from "../../lib/persona.mjs";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { call, commandExists } from "./core.mjs";
import { resolveSpec } from "./models.mjs";
import { runnerRecord, seatProcesses, signalProcesses } from "./processes.mjs";
import { down, readRows, unregisterSeat, writeRows } from "./state.mjs";
import { providerStatus } from "../../lib/providers.mjs";
import { lookup } from "../../lib/model-catalog.mjs";
import { resolveKeys } from "../../lib/provider-keys.mjs";
import { resolveSecrets } from "../../lib/secrets.mjs";
import { signedGet, signedPost } from "../../hooks/lib/api.mjs";
import { resolveProjectSigner } from "../../lib/identity.mjs";
import { takeMachine } from "./remote-up.mjs";
import { SWAP_HERE_ENV } from "./remote-swap.mjs";

const NATIVE = new Set(["codex", "kimi", "claude", "gemini", "dsh"]);

export function swapOptions(input) {
  const { args, machine, local } = takeMachine(input);
  const positional = [];
  const options = { task: "code", difficulty: "medium", provider: "", model: "" };
  if (machine) options.machine = machine;
  if (local) options.local = true;
  for (let i = 0; i < args.length; i++) {
    const key = { "--task": "task", "--difficulty": "difficulty", "--diff": "difficulty", "--provider": "provider", "--model": "model", "--to-seat": "toSeat" }[args[i]];
    if (key) {
      if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error(`missing value for ${args[i]}`);
      options[key] = args[++i];
    } else if (args[i] === "--keep-parked") options.keepParked = true;
    else if (args[i].startsWith("--")) throw new Error(`unknown swap flag ${args[i]}`);
    else positional.push(args[i]);
  }
  const [from, replacement = options.provider ? from : ""] = positional;
  if (!from || !replacement || positional.length > 2) throw new Error("usage: trantor swap <old> [new[:provider/model]] [--provider P] [--model M] [--machine <local-id> | --keep-parked [--machine M | --to-seat S]] [--json]");
  const agent = replacement.split(":")[0];
  if (![from, agent].every(value => /^[A-Za-z0-9_-]+$/.test(value))) throw new Error("invalid seat name");
  if ((options.machine || options.toSeat) && !options.keepParked) throw new Error("remote --machine or --to-seat requires --keep-parked");
  return { ...options, from, replacement, agent };
}

export async function validateReplacement(ctx, options, status = providerStatus) {
  const explicit = options.provider;
  const field = options.replacement.split(":").slice(1).join(":");
  const native = NATIVE.has(options.agent) && !explicit;
  const provider = native ? options.agent : (explicit || field.split("/")[0] || (options.agent === "glm" ? "zai-coding-plan" : options.agent));
  const binary = native ? options.agent : "opencode";
  if (!commandExists(binary, ctx.env)) throw new Error(`${binary} CLI not found on PATH; old seat unchanged`);
  const registryName = provider === "zai-coding-plan" ? "zai" : provider;
  const env = resolveKeys(ctx.env, [join(ctx.home, ".token-scrooge/.env"), join(ctx.home, ".agent-bus/.env")], resolveSecrets(ctx.env));
  const rows = await status({ env, path: env.PATH, only: [registryName] });
  const row = rows[0];
  if (!row || row.state !== "connected") throw new Error(`${provider}: ${row?.reason || "no credential validator available"}; old seat unchanged`);
  const spec = explicit ? `${options.agent}-provider:${provider}${options.model ? `/${options.model}` : ""}` : options.model ? `${options.agent}:${options.model}` : options.replacement;
  const skipped = [];
  const seat = resolveSpec({ ...ctx, env }, spec, options.task, options.difficulty, skipped);
  if (!seat) throw new Error(skipped.join("; "));
  if (native && seat.model && !lookup(seat.model).found) {
    let models = [];
    const cache = join(ctx.home, ".codex/models_cache.json");
    if (options.agent === "codex" && existsSync(cache)) models = JSON.parse(readFileSync(cache, "utf8")).models || [];
    if (!models.some(model => model.slug === seat.model)) throw new Error(`cannot validate native model ${seat.model}; old seat unchanged`);
  }
  if (!native) {
    const catalog = call("opencode", ["models", provider], { env });
    const models = catalog.stdout.split(/\s+/).filter(Boolean).map(m => m.startsWith(`${provider}/`) ? m : `${provider}/${m}`);
    if (!catalog.ok || !models.includes(seat.model)) throw new Error(`model ${seat.model} is not in ${provider}'s available catalog; old seat unchanged`);
  }
  return { ...seat, agent: options.agent, driver: native ? "" : "opencode" };
}

export function pendingPath(ctx, agent) { return join(ctx.home, ".agent-bus", `pending-${agent}-${ctx.project}.json`); }

export function readPending(ctx, agent) {
  const file = pendingPath(ctx, agent);
  if (!existsSync(file)) return { wake: [], bcast: [], seen: [], ask: 0, askTo: "" };
  return JSON.parse(readFileSync(file, "utf8"));
}

function savePending(ctx, agent, pending) {
  const file = pendingPath(ctx, agent);
  writeFileSync(`${file}.swap`, JSON.stringify({ ...pending, agent, project: ctx.project, ts: Date.now() }));
  renameSync(`${file}.swap`, file);
}

// #14856: the remote half of a swap (`trantor swap` over ssh) has no seat session, and the
// machine's host key is often not enrolled on the hub, so it signs as a local human key the hub
// accepts for the project. "" = sign as usual. The name is passed per call and never put in the
// environment: the replacement runner spawned by this swap keeps its own session.
export async function swapSigner(ctx, resolve = resolveProjectSigner) {
  if (ctx.env?.[SWAP_HERE_ENV] !== "1" || ctx.env?.RELAY_SESSION) return "";
  try { return (await resolve(ctx.hub, ctx.project)).name; }
  catch (error) { throw new Error(`${error.message}; old seat unchanged`); }
}

async function hubRequest(ctx, path, body, session) {
  const response = body
    ? await signedPost(`${ctx.hub}${path}`, body, { project: ctx.project, session })
    : await signedGet(`${ctx.hub}${path}`, { project: ctx.project, session });
  if (!response.ok || !response.json?.ok) throw new Error(response.json?.error || response.reason || `hub handoff failed (${response.status})`);
  return response.json;
}

export function swapRuntime(ctx, adapters, spawn, { now = Date.now, pause = setTimeout, requestTimeoutMs = 8000, session = "" } = {}) {
  const signer = session || undefined;
  let pids = [];
  let replacementPid;
  return {
    validate: options => {
      return validateReplacement(ctx, options);
    },
    async start(seat, stage) {
      const staged = { ...ctx, swap: { ...stage, agent: seat.agent, driver: seat.driver } };
      spawn(staged, { ...seat, persona: stage.label });
    },
    async ready(stage) {
      const deadline = now() + 30000;
      while (!existsSync(`${stage.path}.ready`)) {
        if (now() > deadline) throw new Error("replacement did not join the bus within 30s; old seat unchanged");
        await pause(100);
      }
      const ready = JSON.parse(readFileSync(`${stage.path}.ready`, "utf8"));
      let failure = "status=0 reason=readiness deadline elapsed timedOut=false";
      let visible = false;
      while (now() < deadline) {
        const response = await signedGet(`${ctx.hub}/peers?project=${encodeURIComponent(ctx.project)}`, {
          project: ctx.project, session: signer, timeoutMs: Math.min(requestTimeoutMs, deadline - now()),
        });
        if (response.ok && response.json?.peers?.some(p => p.session === ready.session)) { visible = true; break; }
        failure = `status=${response.status} reason=${response.reason || response.json?.error || "replacement absent from roster"} timedOut=${response.timedOut === true}`;
        await pause(Math.min(100, Math.max(0, deadline - now())));
      }
      if (!visible) throw new Error(`replacement registration is not visible on the bus: ${failure}`);
      process.kill(ready.pid, 0);
      replacementPid = ready.pid;
      return ready.session;
    },
    freeze(agent) { pids = seatProcesses(ctx, ctx.project, agent); signalProcesses(pids, "SIGSTOP"); },
    resume() { signalProcesses(pids, "SIGCONT"); },
    transfer: body => hubRequest(ctx, "/contracts/transfer", body, signer),
    async stop(agent) {
      process.kill(replacementPid, 0);
      const unregister = signer ? (c, project, persona) => unregisterSeat(c, project, persona, { session: signer }) : undefined;
      if (await down(ctx, [agent], adapters, unregister ? { unregister } : {})) throw new Error("old seat stopped locally but its hub row could not be removed");
      signalProcesses(pids, "SIGKILL");
    },
    async cancel(stage) {
      // The stage is a process this swap just started here, never a seat on another machine, so
      // down's #14843 remote-stop lookup (a hub roster read) does not apply to it.
      const code = await down(ctx, [stage.label], adapters, {
        elsewhere: async () => null,
        unregister: async () => {
          await unregisterSwapStage(ctx.hub, ctx.project, `${stage.label}:${ctx.project}`);
          return { removed: true };
        },
      });
      if (code) throw new Error("replacement hub row could not be removed");
    },
    release(stage, persona, cursor) {
      writeRows(ctx, readRows(ctx).map(row => row.project === ctx.project && row.persona === stage.label ? { ...row, persona } : row));
      writeFileSync(runnerRecord(ctx, ctx.project, persona), JSON.stringify({ label: stage.label, dir: ctx.dir }));
      updatePersona({ dir: join(ctx.home, ".agent-bus"), project: ctx.project, persona, agent: stage.agent, model: stage.model });
      writeFileSync(`${stage.path}.release`, JSON.stringify({ agent: stage.agent, persona, cursor }));
    },
  };
}

export async function performSwap(ctx, options, runtime) {
  const result = { ok: false, action: "swap", seat: options.from, to: options.agent, moved: [] };
  let stage, frozen = false, transferred = false;
  try {
    const seat = await runtime.validate(options);
    const occupied = [options.from, seat.agent, ...readRows(ctx).filter(row => row.project === ctx.project).map(row => row.persona)];
    const { persona } = allocatePersona({ dir: join(ctx.home, ".agent-bus"), project: ctx.project, agent: seat.agent, model: seat.model, occupied });
    result.to = persona;
    const label = `${options.agent}-swap-${randomUUID().slice(0, 8)}`;
    mkdirSync(ctx.seatDir, { recursive: true });
    stage = { label, path: join(ctx.seatDir, label), persona, agent: seat.agent, model: seat.model };
    await runtime.start(seat, stage);
    const readySession = await runtime.ready(stage);
    frozen = true;
    await runtime.freeze(options.from);
    const pending = readPending(ctx, options.from);
    const target = readPending(ctx, persona);
    const from = `${options.from}:${ctx.project}`, to = `${persona}:${ctx.project}`;
    const handoff = await runtime.transfer({ from, to, project: ctx.project, readySession, _op: `swap-${stage.label}`, heldAsk: pending.ask || 0, pendingIds: pending.wake.map(m => m.id) });
    transferred = true;
    result.moved = [...new Set([...pending.wake.map(m => m.id), ...handoff.moved])];
    const wake = new Map([...target.wake, ...pending.wake, ...handoff.messages].map(m => [m.id, { ...m, to }]));
    savePending(ctx, persona, { ...target, wake: [...wake.values()], bcast: [...new Map([...target.bcast, ...pending.bcast].map(m => [m.id, m])).values()], seen: [...new Set([...target.seen, ...pending.seen])], ask: handoff.messages.some(m => m.re === pending.ask) ? 0 : pending.ask || target.ask, askTo: pending.askTo || target.askTo });
    await runtime.stop(options.from);
    frozen = false;
    await runtime.release(stage, persona, handoff.cursor);
    if (existsSync(pendingPath(ctx, options.from))) unlinkSync(pendingPath(ctx, options.from));
    return { ...result, ok: true };
  } catch (error) {
    if (!transferred) {
      if (frozen) await runtime.resume();
      if (stage) {
        try { await runtime.cancel(stage); }
        catch (cleanupError) { error.message += `; replacement cleanup failed: ${cleanupError.message}`; }
      }
    }
    result.reason = error.message;
    if (transferred) result.reason += "; handoff recorded on hub; old seat held for recovery";
    return result;
  }
}
