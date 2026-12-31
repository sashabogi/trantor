import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { asString } from "./decode.mjs";
import { machineLabel } from "./machine-label.mjs";
import { hostId, readConfig } from "./project.mjs";

export const ORCHESTRATOR_RENEW_MS = 60_000;
const writes = new Set(["/task/update", "/task/checklist-toggle", "/send", "/person-requests/answer", "/dispatch", "/verify"]);

export function orchestrationPolicies(file = process.env.TRANTOR_ORCHESTRATION_FILE) {
  const policies = new Map();
  if (!file) return policies;
  if (!isAbsolute(file)) throw new Error("Use an absolute orchestration config path");
  const config = JSON.parse(readFileSync(file, "utf8"));
  for (const [project, policy] of Object.entries(config.projects)) {
    if (policy.enabled !== true) continue;
    const { hosts, hub } = policy;
    if (!/^[\w.-]{1,80}$/.test(project) || !Array.isArray(hosts) || hosts.length < 2 ||
        !/^https?:\/\//.test(hub) || new URL(hub).origin !== hub || policy.mode !== "ask" || policy.concurrency !== 1) {
      throw new Error("Expected a pinned hub origin, primary and standby, ASK and concurrency 1");
    }
    for (const host of hosts) {
      if (!/^[\w.-]{1,60}$/.test(asString(host.machine) || "") ||
          !asString(host.session)?.endsWith(":" + project) || !/^[\w.-]+:[\w.-]+$/.test(host.session) ||
          !/^[a-f0-9]{64}$/.test(asString(host.pubkey) || "") ||
          !isAbsolute(asString(host.checkout) || "") || !["claude", "codex", "kimi", "glm", "deepseek"].includes(host.agent)) {
        throw new Error("Invalid orchestrator host for " + project);
      }
    }
    for (const key of ["machine", "session", "pubkey"]) {
      if (new Set(hosts.map(host => host[key])).size !== hosts.length) throw new Error("Duplicate orchestrator " + key);
    }
    policies.set(project, hosts.map(host => ({ ...host, project, hub })));
  }
  return policies;
}

export function localMachine() {
  return machineLabel(readConfig()) || hostId();
}

export function primaryHost({ policies, project, session, directory, hub, machine, env = process.env }) {
  if (String(env.CLAUDE_CODE_ENTRYPOINT || "").startsWith("sdk-") || env.TRANTOR_SEAT) return null;
  const primary = policies.get(project)?.[0];
  if (!primary || primary.session !== session || primary.machine !== machine || primary.hub !== hub) return null;
  return realpathSync(primary.checkout) === realpathSync(directory) ? primary : null;
}

export function leaseClient(host, post) {
  let generation;
  let renewalGeneration;
  let pending;
  let lostReason;
  let stopped = false;
  async function renew() {
    const payload = { project: host.project, machine: host.machine };
    const send = body => post("/orchestrator/lease", body);
    let result = await send({ ...payload, generation: renewalGeneration });
    const twinHolds = () => result.json?.holder?.state === "held" && result.json.holder.session === host.session;
    // A lease that ran out, or that the standby took meanwhile, is claimed again; the hub settles the rank.
    if (renewalGeneration && result.status === 409 && !twinHolds()) result = await send(payload);
    // Our own claim whose answer got lost: take up its generation now.
    if (result.status === 409 && twinHolds() && result.json.holder.own === true) {
      result = await send({ ...payload, generation: result.json.holder.generation });
    }
    // Against a newer copy of this same session, only renew until it lets go, or the two take turns forever.
    if (result.status === 409 && twinHolds()) renewalGeneration = result.json.holder.generation;
    const lease = result.json;
    if (!result.ok || lease?.session !== host.session || lease.machine !== host.machine ||
        !Number.isSafeInteger(lease.generation) || lease.generation < 1) {
      const holder = result.json?.holder;
      const reason = result.json?.error || "lease unavailable";
      throw new Error(holder?.state === "held"
        ? `${reason}; held by ${holder.session} on ${holder.machine}. Have that relay release its lease or wait for expiry; this relay retries automatically each minute.`
        : reason);
    }
    renewalGeneration = generation = lease.generation;
    lostReason = undefined;
    return lease;
  }
  const needsLease = path => writes.has(path) || /^\/dispatch\/[^/]+\/verify$/.test(path);
  function beat() {
    if (stopped) return Promise.reject(new Error(lostReason || "orchestrator lease stopped"));
    pending ??= renew().catch(error => { generation = undefined; lostReason = error.message; throw error; }).finally(() => { pending = null; });
    return pending;
  }
  return {
    beat,
    // A write that finds the lease lost asks for it once more, rather than wait for the next minute's beat.
    // `yields` tells whether this session gave the lease up for good. It runs `ps`, so it is asked only here.
    async recover(path, yields = () => false) {
      if (!generation && !stopped && needsLease(path) && !yields()) await beat().catch(() => {});
    },
    async release() {
      stopped = true;
      await pending?.catch(() => {});
      const held = generation;
      generation = undefined;
      if (!held) return;
      const result = await post("/orchestrator/lease", {
        project: host.project, machine: host.machine, generation: held, release: true,
      });
      if (!result.ok && result.status !== 409) throw new Error(result.json?.error || "lease release failed");
    },
    decorate(path, body) {
      if (!needsLease(path)) return body;
      if (!generation) throw new Error(lostReason ? `orchestrator lease lost: ${lostReason}` : "orchestrator lease unavailable");
      return { ...body, orchestratorGeneration: generation };
    },
  };
}

export function releaseLeaseOnEnd(input, client, timer, onError) {
  input.once("end", () => {
    clearInterval(timer);
    void client.release().catch(onError);
  });
}
