// The doctor's row about owner keys on a machine that runs seats.
import { enrollSocket, ownerIdentity } from "../enroll.mjs";
import { humanCandidates, load } from "../identity.mjs";
import { askBroker } from "./client.mjs";
import { installed } from "./service.mjs";

const GUIDE = "docs/guide/add-a-machine.md, \"Run seats under an ordinary account\"";

const holdsOwnerKey = () => !!ownerIdentity()?.privkey || humanCandidates().some(name => load(name)?.privkey);

/// { level: ok | warn, message, fix } or null when there is nothing to say.
export async function enrollDoctorRow({ platform = process.platform, seatsCanRun, socket = enrollSocket(), ownerKey = holdsOwnerKey(), service = installed() }) {
  if (platform !== "linux") return null;
  if (socket) {
    if (ownerKey) return { level: "warn", message: "this account uses the enrolment service but still holds a person's key, which every seat here can read", fix: "move that key to the account that runs the service, then delete it here" };
    const answer = await askBroker(socket, { status: true }, 3000).catch(error => ({ code: error.code }));
    if (answer.ok) return { level: "ok", message: `seats enrol through the service at ${socket}` };
    return { level: "warn", message: `the enrolment service at ${socket} ${answer.code === "EACCES" ? "is closed to this account" : "does not answer"}, so new seats can't enrol`,
      fix: answer.code === "EACCES" ? "add this account to the service's group and sign in again" : "trantor enroll-service status   (on the account that installed it)" };
  }
  if (service) return { level: "ok", message: "the enrolment service is installed, so seats belong in an account without an owner key" };
  if (!ownerKey || !seatsCanRun) return null;
  return { level: "warn", message: "seats on this machine can read this account's owner key, and with it approve their own requests", fix: GUIDE };
}
