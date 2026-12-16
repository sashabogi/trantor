// The signed hub client the Capture commands share: one request shape, one error rule.
import { DEFAULT_HUB_URL, readConfig } from "../project.mjs";
import { sfetchJson } from "../signed-fetch.mjs";

/** The intake belongs to no project, so no project pin can route it: it lives on the machine's
 *  default hub. */
export function intakeHub(env = process.env) {
  return String(env.RELAY_URL || readConfig(env)?.url || DEFAULT_HUB_URL).replace(/\/+$/, "");
}

/** A seat already holds a session identity (RELAY_SESSION); the Capture app signs as the human. */
export async function hubClient(hub, resolveIdentity, env = process.env) {
  const identity = env.RELAY_SESSION ? null : await resolveIdentity();
  const sender = identity?.name || env.RELAY_SESSION;
  const request = async (path, payload) => {
    const response = await sfetchJson(`${hub}${path}`, { method: payload === undefined ? "GET" : "POST", payload, identity, name: sender, signal: AbortSignal.timeout(15000) });
    const body = await response.json();
    if (!response.ok || body.error) throw new Error(body.error || `Hub HTTP ${response.status}`);
    return body;
  };
  return { request, sender };
}
