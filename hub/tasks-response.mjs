import { createHash } from "node:crypto";

// Hash the authorized projection, so any visible change invalidates the revision.
export function tasksResponse(payload, since) {
  const rev = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  return since === rev ? { rev, unchanged: true } : { ...payload, rev };
}
