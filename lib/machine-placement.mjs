import { resolveProjectSigner } from "./identity.mjs";
import { signedGet, signedPost } from "../hooks/lib/api.mjs";
import { resolveHub } from "./project.mjs";
import { freshHealth, knownMachines, probeMachine, readMachinesConfig, SSH_ROUTE } from "./machines.mjs";

// An SSH health sample bootstraps the first seat; its runner keeps the same heartbeat alive.
export async function placementMachines(project, { config = readMachinesConfig(), get = signedGet, post = signedPost, probe = probeMachine, hub = resolveHub(project), session, signer = resolveProjectSigner } = {}) {
  session ||= process.env.RELAY_SESSION || (await signer(hub, project)).name;
  const response = await get(`${hub}/machines/health`, { project, session, timeoutMs: 8000 });
  if (!response.ok) throw new Error(response.reason || "Could not read machine health from the hub.");
  return Promise.all(knownMachines(config).map(async row => {
    let health = response.json?.machines?.find(item => item.machine === row.label);
    try {
      if (!SSH_ROUTE.test(row.ssh)) throw new Error("No valid SSH route configured.");
      if (!freshHealth(health)) {
        const sample = probe(row.ssh);
        if (sample.machine !== row.label) throw new Error("SSH now reaches a different machine. Remove this route and add the correct device.");
        const beat = await post(`${hub}/machines/health`, { ...sample.health, project }, { project, session, timeoutMs: 8000 });
        if (!beat.ok) throw new Error(beat.json?.error || beat.reason || "The hub rejected the machine's health probe.");
        health = { ...sample.health, ts: Date.now() };
      }
      const available = freshHealth(health);
      return { ...row, available, reason: available ? "" : "No fresh machine heartbeat." };
    } catch (error) { return { ...row, available: false, reason: error.message }; }
  }));
}
