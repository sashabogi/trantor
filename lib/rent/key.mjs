// #19194: the keys for the rental services. They stay on this computer: not printed, not sent to the hub, not to the rented machine.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveSecrets } from "../secrets.mjs";

const LINE = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)[ \t]*=[ \t]*(.*?)[ \t\r]*$/gm;

function fromFile(home, folder) {
  let text;
  try { text = readFileSync(join(home, folder, "credentials.env"), "utf8"); }
  catch (error) { if (error.code === "ENOENT") return {}; throw error; }
  return Object.fromEntries([...text.matchAll(LINE)].map(([, name, value]) => [name, value.replace(/^(["'])(.*)\1$/, "$2")]));
}

function reader(folder, { env = process.env, home = homedir() } = {}) {
  const secrets = resolveSecrets(env), file = fromFile(home, folder);
  return name => env[name] || secrets[name] || file[name] || "";
}

/** The RunPod key, or "" when this computer has none. */
export const rentKey = options => reader(".runpod", options)("RUNPOD_API_KEY");

/** The Vast.ai accounts of this computer, the active one first: [{ name, key }]. */
export function vastAccounts(options) {
  const read = reader(".vast", options), active = read("VAST_API_KEY");
  const accounts = ["primary", "secondary"].map(name => ({ name, key: read(`VAST_API_KEY_${name.toUpperCase()}`) })).filter(account => account.key);
  if (active && !accounts.some(account => account.key === active)) accounts.push({ name: "main", key: active });
  return accounts.sort((a, b) => Number(b.key === active) - Number(a.key === active));
}

const noKey = (service, name) => `This computer has no ${service} key. Store it with: printf '%s' "$KEY" | trantor secrets set ${name}`;
export const NO_KEY = { runpod: noKey("RunPod", "RUNPOD_API_KEY"), vast: noKey("Vast.ai", "VAST_API_KEY") };
