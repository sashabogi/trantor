// #17754: what may leave this machine and which names may be written on the next one.
import { findSecrets } from "../scrub.mjs";
const KEY_NAMES = new RegExp(
  "^(?:id_(?:rsa|dsa|ecdsa|ed25519).*(?<!\\.pub)|[._]netrc|\\.git-credentials|\\.pgpass|\\.htpasswd|\\.pypirc" +
  "|credentials\\.json|\\.envrc|kubeconfig|secrets\\.json|service-account.*\\.json)$", "i");
const KEY_TYPES = /\.(?:pem|key|p12|pfx|p8|ppk|jks|keystore|kdbx)$/i, KEY_FOLDERS = /^\.(?:ssh|gnupg|aws|kube)$/i,
  NPM_TOKEN = /_(?:authToken|auth|password)\s*=\s*["']?[^\s"'$]/;
export function nameReason(path) {
  const parts = path.split("/"), name = parts.at(-1);
  if (contentReason("", Buffer.from(path))) return "the file name seems to hold a secret";
  if (name === "config.json" && parts.at(-2) === ".docker") return "container credentials stay here";
  if (parts.some(part => !/^\.env\.(?:example|sample|template)$/i.test(part) &&
    /^(?:\.env(?:\.|$)|\.dev\.vars(?:\.|$)|secrets\.ya?ml$)|\.(?:env|tfstate|tfvars)(?:\.|$)/i.test(
      part))) return "environment files stay on this machine";
  if (KEY_NAMES.test(name) || KEY_TYPES.test(name) || parts.slice(0, -1).some(part => KEY_FOLDERS.test(
    part))) return "it looks like a key or credential file";
  return "";
}
export function contentReason(path, data) {
  const text = data.toString("latin1").replaceAll("\0", ""), [secret] = findSecrets(text);
  if (secret) return `it seems to hold a secret (${secret.kind})`;
  if (/-----BEGIN PGP PRIVATE KEY BLOCK-----/i.test(text)) return "it seems to hold a secret (PGP key)";
  if (/(?:aws[_ -]?)?secret[_ -]?access[_ -]?key["']?\s*[:=]\s*["']?[^\s"'$]{16,}/i.test(
    text)) return "it seems to hold a secret (AWS secret key)";
  if (/[a-z][a-z0-9+.-]{1,30}:\/\/[^\s/:@]*:[^\s/@]+@/i.test(text)) return "it seems to hold a secret (password in a URL)";
  if (/(?:^|\/)\.env(?:\.|$)|\.(?:json|ya?ml|toml|ini|conf|config|cfg|env)(?:\.(?:example|sample|template))?$/i.test(path) &&
    /\b(?:[a-z0-9_]*_)?password["']?\s*[:=]\s*(?:"[^"$]{8,}"|'[^'$]{8,}'|[^\s"'$}{]{8,}(?:\s|$))/i.test(
      text)) return "it seems to hold a secret (password)";
  if (/\.(?:js|mjs|cjs|jsx|py|sh)$/i.test(path)
  && /\b(?:[a-z0-9_]*_)?password["']?\s*[:=]\s*(?:"[^"$]{8,}"|'[^'$]{8,}'|`[^`$]{8,}`)/i.test(text)) {
    return "it seems to hold a secret (literal password)";
  }
  if (/\.sh$/i.test(path) && /\b(?:[a-z0-9_]*_)?password=[^\s"'`$\\;]{8,}(?:\s|$)/i.test(text)) {
    return "it seems to hold a secret (literal password)";
  }
  if (/(?:^|\/)\.npmrc$/i.test(path) && NPM_TOKEN.test(text)) return "it seems to hold a secret (npm token)";
  return "";
}
export const sizeReason = (size, max) =>
  `it is ${Math.ceil(size / 1048576)} MB and the limit is ${Math.floor(max / 1048576)} MB`;
const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
export function safePath(path) {
  if (!path || path.startsWith("/") || path.includes("\0")) return false;
  return path.split("/").every(part => {
    if (!part || part === "." || part === "..") return false;
    const plain = Buffer.from(part, "latin1").toString("utf8").replace(HFS_IGNORED, "").toLowerCase();
    return plain.split(/[\\:]/).every(piece => !/^(?:\.git|git~\d+)[ .]*$/.test(piece));
  });
}
export function safeBranch(name) {
  if (!name || name.startsWith("-") || name.length > 200 || name === "HEAD" || name === "@" || /[\x00-\x20\x7f~^:?*[\\\ufffd]/.test(
    name)) return false;
  if (name.includes("..") || name.includes("@{") || name.includes("//") || name.endsWith("/") || name.endsWith(".")) return false;
  return name.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock"));
}
export const refPart = text => String(text).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "x";
export const safeText = value => contentReason("", Buffer.from(value)) ? "[held]" : value;
export function originUrl(value) {
  const url = String(value ?? "");
  if (/[\x00-\x20\x7f]/.test(url)) return "";
  const network = /^(https|ssh):\/\/(?:([\w.-]+)@)?([A-Za-z0-9][\w.-]*)(?::(\d{1,5}))?\/([\w.][\w./-]*)$/.exec(url);
  const scp = /^(?:([\w.-]+)@)?([A-Za-z0-9][\w.-]*):(\/?[\w.][\w./-]*)$/.exec(url);
  let plain = "";
  if (network) {
    const [, scheme, user, host, port, path] = network;
    if (port && (+port < 1 || +port > 65535)) return "";
    plain = `${scheme}://${scheme === "ssh" && user === "git" ? "git@" : ""}${host}${port ? ":" + port : ""}/${path}`;
  } else if (scp) {
    const [, user, host, path] = scp;
    plain = `${user === "git" ? "git@" : ""}${host}:${path}`;
  }
  return plain && !contentReason("", Buffer.from(plain)) ? plain : "";
}
