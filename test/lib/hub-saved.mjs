// The hub writes bus.json on a tick and does not write on the way out. Before a test stops a hub, it waits here:
// a saved file that holds a mark made now also holds everything the hub was told before it.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eventually } from "./waits.mjs";

export async function hubSaved(hub) {
  const mark = `saved-${randomUUID()}`;
  const response = await fetch(`${hub.base}/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ session: mark, project: "saved-mark", kind: "crew" }) });
  if (!response.ok) throw new Error(`the hub refused the save mark: ${response.status}`);
  await eventually(() => readFileSync(join(hub.dir, "bus.json"), "utf8").includes(mark), "the hub to save its state");
}
