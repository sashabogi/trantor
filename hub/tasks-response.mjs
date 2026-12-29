import { createHash } from "node:crypto";

const serializedResponses = new WeakMap();
export const tasksResponseJson = response => serializedResponses.get(response);

// Hash the authorized projection, so any visible change invalidates the revision.
export function tasksResponse(payload, since) {
  const encoded = JSON.stringify(payload);
  const rev = createHash("sha256").update(encoded).digest("hex");
  if (since === rev) return { rev, unchanged: true };
  const response = { ...payload, rev };
  serializedResponses.set(response, `${encoded.slice(0, -1)},"rev":${JSON.stringify(rev)}}`);
  return response;
}
