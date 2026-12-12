#!/usr/bin/env node
import { configGet, configSet, configUnset, configList, configProbes, denyList, denyAdd, denyRemove } from "../lib/config-settings.mjs";
import { resolveConfigSetting } from "../lib/config-schema.mjs";

const USAGE = "trantor config get <key> | set <key> <value> | unset <key> | list | deny list [--reveal] | deny add <entry> | deny remove <id> | probes <project> [--json]";

function parseValue(key, text) {
  const row = resolveConfigSetting(key);
  if (key === "contextWindow" && text === "auto") return "auto";
  try { return JSON.parse(text); }
  catch { if (row.type === "string") return text; throw new Error(`Value for ${key} must be JSON (${row.type})`); }
}

try {
  const argv = process.argv.slice(2);
  const separator = argv.indexOf("--");
  const json = argv[0] === "--json" || (separator < 0 && argv.at(-1) === "--json");
  if (argv[0] === "--json") argv.shift();
  if (separator < 0 && argv.at(-1) === "--json") argv.pop();
  if (argv[0] === "--") argv.shift();
  const [command, key, value] = argv;
  let result;
  if (command === "get" && argv.length === 2) result = configGet(key);
  else if (command === "set" && argv.length === 3) result = configSet(key, parseValue(key, value));
  else if (command === "unset" && argv.length === 2) result = configUnset(key);
  else if (command === "list" && argv.length === 1) result = configList();
  else if (command === "probes" && argv.length === 2) result = configProbes(key);
  else if (command === "deny" && key === "list" && (argv.length === 2 || (argv.length === 3 && value === "--reveal"))) result = denyList(value === "--reveal");
  else if (command === "deny" && key === "add" && argv.length === 3) result = denyAdd(value);
  else if (command === "deny" && key === "remove" && argv.length === 3) result = denyRemove(value);
  else throw new Error(`usage: ${USAGE}`);
  if (json) console.log(JSON.stringify(result));
  else if (command === "deny") {
    console.log(`${result.count} deny entries · ${result.path}`);
    for (const row of result.entries) console.log(`${row.id}\t${row.value ?? row.masked}`);
  } else if (command === "list") {
    console.log(result.path);
    for (const row of result.settings) console.log(`${row.key}\t${JSON.stringify(row.value)}\t${row.configured ? "configured" : "default"}\t${row.doc}`);
  } else console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
