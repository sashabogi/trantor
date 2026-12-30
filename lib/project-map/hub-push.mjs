// Send the local map to the hub's /project-map copy, so the Mac app and the phone can read it.
import { readFileSync } from "node:fs";
import { mapHome, loadMap } from "./engine.mjs";

/** Push the project's map to its hub. Returns { ok: true } or { ok: false, error }. */
export async function pushMapToHub(project, { session } = {}) {
  const map = loadMap(project);
  if (!map) return { ok: false, error: `no local map for ${project}` };
  try {
    const size = readFileSync(`${mapHome(project)}/map.json`, "utf8").length;
    if (size > 2 * 1024 * 1024) return { ok: false, error: `map is ${size} bytes, over the hub limit` };
    const { signedPost } = await import("../../hooks/lib/api.mjs");
    const response = await signedPost("/project-map", map, { project, session, timeoutMs: 10_000 });
    if (!response.ok) return { ok: false, error: response.json?.error || response.reason || `The hub refused the map (${response.status || "no response"}).` };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error.message || error) };
  }
}
