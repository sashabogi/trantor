#!/usr/bin/env node
/* oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: config.json is user-editable external input; thresholds validates its optional number/object fields at that I/O boundary. */
// trantor balances: how much credit is left on each provider, so you can refill before a build
// stalls. Queries each provider with the env keys and pushes the snapshot to the hub.
// Usage: trantor balances [--json] [--no-push] [--require-push]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { fetchBalances, isLow, fmtBalance, snapshotPayload, DEFAULT_LOW, DEFAULT_LOW_QUOTA_PCT } from "../lib/balances.mjs";
import { busDir, hostId, readConfig } from "../lib/project.mjs";
import { machineLabel } from "../lib/machine-label.mjs";
import { detectedCliBalanceRows } from "../lib/providers.mjs";
import { loadProfile } from "./profile.mjs";
import { resolveKeys } from "../lib/provider-keys.mjs";
import { publishUsageEnabled } from "../hooks/lib/balance-check.mjs";
import { publishBudgetSnapshot } from "../lib/balance-publish.mjs";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const noPush = args.includes("--no-push");
const requirePush = args.includes("--require-push");

// API-key providers stay profile-scoped so ambient keys are never scraped. Claude and Codex are
// machine CLI logins: the registry admits them from binary + credential + live-probe detection.
const profileProviders = loadProfile().providers || {};
const configured = Object.keys(profileProviders);

let _qpct = DEFAULT_LOW_QUOTA_PCT;
function thresholds() {
  try { const c = JSON.parse(readFileSync(join(homedir(), ".agent-bus", "config.json"), "utf8")); if (typeof c.lowQuotaPct === "number") _qpct = c.lowQuotaPct; if (c.lowBalance && typeof c.lowBalance === "object") return { ...DEFAULT_LOW, ...c.lowBalance }; } catch {}
  return DEFAULT_LOW;
}

const env = resolveKeys(process.env);
const detected = await detectedCliBalanceRows({ env });
const detectedProviders = new Set(detected.map((row) => row.provider));
const profileScoped = await fetchBalances(env, {
  only: configured.filter((provider) => !detectedProviders.has(provider) && provider !== "claude" && provider !== "codex"),
});
const balances = [...detected, ...profileScoped];
const low = thresholds();

// Push to the project and LOCAL hubs. Manual reports are best-effort;
// --require-push makes the scheduled collector fail unless the project hub accepts the snapshot.
// "publishUsage": false means a seats-only machine: skip both pushes but still print the report.
let publishFailed = false;
if (!noPush && publishUsageEnabled(join(busDir(), "config.json"))) {
  const machine = machineLabel(readConfig()) || hostId();
  const snap = snapshotPayload(balances, { machine, profile: profileProviders });
  try { await publishBudgetSnapshot(snap, { required: requirePush }); }
  catch (error) { publishFailed = true; console.error(`balances: ${error.message}`); }
}

if (asJson) { console.log(JSON.stringify({ balances, low: balances.filter((b) => isLow(b, low, _qpct)).map((b) => b.provider) }, null, 2)); process.exit(publishFailed ? 1 : 0); }

if (!balances.length) {
  if (!configured.length) {
    console.log("no quota profile set — Trantor doesn't know which providers you use.");
    console.log("declare them:  trantor profile set claude=max kimi=coding-plan deepseek=api zai=coding-plan");
  } else {
    console.log(`configured providers: ${configured.join(", ")} — but none expose a balance/quota API with a key present.`);
    console.log("(subscriptions like claude/codex/gemini have nothing to refill; prepaid/coding-plan providers need their key in the env.)");
  }
  process.exit(publishFailed ? 1 : 0);
}
console.log("PROVIDER CREDITS\n");
for (const b of balances) {
  const hasNum = b.ok && (b.remaining != null || b.remainingPct != null);
  const flag = isLow(b, low, _qpct) ? "  🔴 REFILL SOON" : (hasNum ? "  🟢" : "");
  console.log("  " + fmtBalance(b) + flag);
}
const lows = balances.filter((b) => isLow(b, low, _qpct));
if (lows.length) console.log(`\n⚠ ${lows.length} provider(s) low — top up / pace: ${lows.map((b) => b.label).join(", ")}`);
if (publishFailed) process.exitCode = 1;
