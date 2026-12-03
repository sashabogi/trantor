#!/usr/bin/env node
// Browse live crew models and preview the same routing used at launch.
import { execSync, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { existsSync, statSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
import { loadWorld } from "./advise.mjs";
import { discoverModels } from "../lib/discovery/index.mjs";

const H = homedir();
const C = { dim: "\x1b[2m", grn: "\x1b[32m", gold: "\x1b[38;5;208m", off: "\x1b[0m" };
const has = (c) => { try { execSync(`command -v ${c}`, { stdio: "ignore", shell: "/bin/sh" }); return true; } catch { return false; } };
const SCROOGE = (() => {
  const bundled = join(dirname(dirname(fileURLToPath(import.meta.url))), "engine", "bin", "scrooge");
  if (existsSync(bundled)) return bundled;
  try { return execSync("command -v scrooge", { encoding: "utf8" }).trim(); } catch { return "scrooge"; }
})();

function routePick(candList, diff) {
  const result = spawnSync("python3", [SCROOGE, "route", "--candidates", candList.join(" "),
    "-t", "code", "-d", diff, "--json"], { encoding: "utf8" });
  try { return JSON.parse(result.stdout); }
  catch { return { error: "router unavailable", unpriced: [] }; }
}

export function formatModels(rows) {
  return rows.map(row => {
    const lines = row.models.map(model =>
      `  ${model.id ?? "?"}  [${model.state}]\n    source: ${model.source}\n    checkedAt: ${model.checkedAt}\n    ${model.reason}`);
    return `${row.provider}\n${lines.join("\n")}`;
  }).join("\n\n");
}

export async function runModels(args, options = {}) {
  const flags = new Set(["--all", "--json", "--refresh", "--no-cache"]);
  if (args.some(arg => arg.startsWith("-") && !flags.has(arg))) throw new Error("Usage: trantor models [provider | --all] [--json] [--refresh] [--no-cache]");
  const names = args.filter(arg => !flags.has(arg));
  if (names.length > 1 || (names.length && args.includes("--all"))) throw new Error("Choose one provider or --all");
  const world = options.world ?? loadWorld();
  const name = names[0]?.toLowerCase();
  const seat = name && (world.roster[name] || Object.values(world.roster).find(item => item.provider === name || item.providerOc === name));
  const provider = seat?.providerOc || seat?.provider || name;
  const roster = provider && !Object.values(world.roster).some(item => item.providerOc === provider || item.provider === provider)
    ? { ...world.roster, [provider]: { providerOc: provider } } : world.roster;
  const rows = await discoverModels(roster, { ...options, refresh: args.includes("--refresh"),
    cachePath: args.includes("--no-cache") ? false : options.cachePath });
  const selected = provider ? rows.filter(row => row.provider === provider) : rows;
  const output = options.output ?? console.log;
  if (args.includes("--json")) { output(JSON.stringify(selected, null, 2)); return selected; }
  output(formatModels(selected));
  if (provider && seat?.cli === "opencode") {
    const models = selected.flatMap(row => row.models).filter(model => model.id && model.state !== "unknown").map(model => model.id);
    if (models.length && (existsSync(SCROOGE) || has("scrooge"))) {
      output(`\n${C.gold}router picks (code task):${C.off}`);
      for (const difficulty of ["easy", "medium", "hard"]) {
        const pick = routePick(models, difficulty);
        output(`  ${difficulty.padEnd(7)} → ${pick.qualified || pick.error}`);
      }
      const caps = join(process.env.SCROOGE_HOME || join(H, ".token-scrooge"), "capabilities.json");
      const ageDays = existsSync(caps) ? (Date.now() - statSync(caps).mtimeMs) / 86400e3 : Infinity;
      if (ageDays > 9) output("(scores missing or stale — run scrooge-capabilities to refresh routing scores)");
    }
  }
  return selected;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runModels(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
