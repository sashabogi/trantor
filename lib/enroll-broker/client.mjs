// The seat's side of the enrolment service: one signed request over the Unix socket, one line back.
import { connect } from "node:net";
import { signRequest } from "../identity.mjs";

/// What a request signs. The path exists on no hub, so neither side takes a signature made for the other.
export const signedPart = ({ name, project, kind, pubkey }) =>
  ({ method: "POST", path: "/enroll-broker", body: JSON.stringify([name, project, kind, pubkey]) });

export function enrollRequest(identity, project, kind = identity.kind || "agent") {
  const request = { name: identity.name, project, kind, pubkey: identity.pubkey };
  return { ...request, proof: signRequest(identity, signedPart(request)) };
}

/// Resolves with the service's answer. Rejects when nobody is there, it stays silent or it says something else.
export function askBroker(socket, request, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    let text = "";
    const client = connect(socket, () => client.write(JSON.stringify(request) + "\n"));
    const timer = setTimeout(() => client.destroy(new Error("the enrolment service did not answer in time")), timeoutMs);
    client.setEncoding("utf8");
    client.on("data", part => {
      text += part;
      if (text.length > 8192) client.destroy(new Error("the enrolment service sent too much"));
    });
    client.on("error", reject);
    client.on("close", () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(text)); } catch { reject(new Error("the enrolment service did not answer")); }
    });
  });
}
