import { redact } from "../scrub.mjs";
const KNOWN = ["The Node archive checksum does not match.", "The official archive checksum is missing.", "Use the ordinary invited account, not root.", "The destination exists and is not a managed project copy.", "A managed project copy must not have remotes.", "The managed checkout has switched branches. Keep its work and review it before setup.", "The boot supervisor or heartbeat did not become ready. Check the account service logs."];
export function reasonOf(error, id) {
  const diagnostic = String(error.diagnostic || "");
  const known = KNOWN.find(message => diagnostic.includes(message));
  if (known) return known;
  if (error.connectionLost) return `The connection was lost during the ${id} step. Check SSH connectivity and try again.`;
  const last = (diagnostic || error.message || "The remote command failed.").trim().split(/\r?\n/).filter(Boolean).at(-1);
  return redact(last).replace(/\/(?:Users|home)\/[^\s/'\"]+|\/root(?=\/|\s|$)/g, "~")
    .replace(/((?:token|password|secret|api[_-]?key)\s*[=:]\s*)\S+/gi, "$1[REDACTED]").slice(0, 600);
}
