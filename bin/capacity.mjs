#!/usr/bin/env node
// #14653: trantor capacity — the live ledger on your terminal: provider budgets with every window
// and reset, prepaid balances, the burn rate, machine load/memory/swap/disk/seats, and each seat's
// last turn and real model. Read-only, straight from GET /capacity.

// Degraded by design: when the hub is unreachable the CLI falls back to the LOCAL provider
// balances (same sources `trantor balances` reads) and says it is local-only — machines, seats and
// burn rate print unknown, never a guess.
// Usage: trantor capacity [--json] [--version 1 [--snapshot <id>]]
import { recentMachine } from "../lib/work-runs.mjs";
import { guardianLine } from "../lib/guardian/summary.mjs";
import { signedGet, sessionContext, relayUrl } from "../hooks/lib/api.mjs";
import { fetchBalances, fmtBalance, keptReadingExpired } from "../lib/balances.mjs";
import { loadProfile } from "./profile.mjs";
import { resolveKeys } from "../lib/provider-keys.mjs";
import { detectedCliBalanceRows } from "../lib/providers.mjs";
import { fmtBytes, fmtAge, fmtCount, fmtReset } from "../lib/capacity.mjs";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const { project } = sessionContext();
const hub = relayUrl(project);

// #14678: --version 1 is the planner's envelope; an unreachable hub gives the cached one, localOnly, no token.
const versionAt = args.indexOf("--version");
if (versionAt > -1 && args[versionAt + 1] === "1") {
  const { readCapacity } = await import("../lib/dispatcher/preflight.mjs");
  const { busDir } = await import("../lib/project.mjs");
  const snapshotAt = args.indexOf("--snapshot");
  const envelope = await readCapacity({ get: (path) => signedGet(path, { timeoutMs: 5000, project }), busDir: busDir(), project,
    snapshotId: snapshotAt > -1 ? args[snapshotAt + 1] : null });
  if (asJson) console.log(JSON.stringify(envelope, null, 2));
  else if (envelope.refused) console.log(`hub refused the planning view: ${envelope.code}`);
  else if (envelope.localOnly) console.log(`hub unreachable (${envelope.reason}) — LOCAL ONLY: ${envelope.envelope ? `cached planning view ${Math.round(envelope.sourceAgeMs / 1000)}s old` : "no cached planning view"}; no dispatch token.`);
  else if (!envelope.versioned) console.log("this hub has no planning view yet (it answered with the display ledger); run trantor capacity for that view");
  else console.log(`planning snapshot ${envelope.snapshotId} · policy ${envelope.policyVersion ?? "unknown"}${envelope.degraded?.length ? ` · degraded: ${envelope.degraded.join(", ")}` : ""}`);
  process.exit(envelope.refused ? 1 : 0);
}

const response = await signedGet(`/capacity?project=${encodeURIComponent(project)}`, { timeoutMs: 5000, project });

if (!response.ok && response.status !== 0) {
  console.error(`hub refused: ${response.json?.error || response.reason || `HTTP ${response.status}`}`);
  process.exit(1);
}

if (!response.ok) {
  // Hub down: local balances only (profile-scoped, exactly what `trantor balances` would fetch).
  const profileProviders = loadProfile().providers || {};
  const configured = Object.keys(profileProviders);
  const env = resolveKeys(process.env);
  const detected = await detectedCliBalanceRows({ env });
  const detectedProviders = new Set(detected.map((row) => row.provider));
  const profileScoped = await fetchBalances(env, {
    only: configured.filter((p) => !detectedProviders.has(p) && p !== "claude" && p !== "codex"),
  });
  const balances = [...detected, ...profileScoped];
  const reason = response.reason || "unreachable";
  if (asJson) {
    console.log(JSON.stringify({ degraded: "local-only", localOnly: true, reason, hub, balances, budgets: null, burn: null, machines: null, seats: null }, null, 2));
  } else {
    console.log(`hub unreachable (${reason}) — LOCAL BALANCES ONLY; machines, seats and burn rate unknown.`);
    console.log(`hub: ${hub}\n`);
    if (!balances.length) console.log("no local balance rows (no keys in env / no quota profile on this machine)");
    for (const b of balances) console.log("  " + fmtBalance(b));
  }
  process.exit(0);
}

const ledger = response.json || {};
if (Array.isArray(ledger.machines)) ledger.machines = ledger.machines.filter(m => recentMachine(m));
if (asJson) { console.log(JSON.stringify(ledger, null, 2)); process.exit(0); }

const budgets = ledger.budgets || {};
console.log(`TRANTOR CAPACITY — hub ${hub}${budgets.snapshotAgeMs != null ? ` · budgets ${fmtAge(budgets.snapshotAgeMs)}` : ""}\n`);

console.log("PROVIDER BUDGETS");
const providers = budgets.providers || [];
if (!providers.length) console.log("  unknown — no balance snapshot on the hub yet (run: trantor balances)");
for (const p of providers) {
  const machine = p.machine ? ` · ${p.machine}` : "";
  const via = p.via ? ` · via ${p.via}` : "";
  const age = p.ageMs != null ? ` · ${fmtAge(p.ageMs)}` : "";
  const low = p.low ? "  🔴 REFILL SOON" : "";
  // #17509: a collector re-serving its last good row publishes ok:true with the probe's failure
  // beside it. Past that reading's window the failure is the line; inside it the number prints,
  // dated, with the reason the live read failed.
  const dead = Boolean(p.probeError) && keptReadingExpired(p);
  const kept = p.probeError && !dead && p.observedAt != null ? ` · kept from ${fmtAge(Math.max(0, Date.now() - p.observedAt))} ago · last read failed: ${p.probeError}` : "";
  if (!p.ok || dead) { console.log(`  ${p.label}${machine}${via}${age}: ⚠ ${p.error || p.probeError || "unread"}${low}`); continue; }
  if (p.kind === "windows") {
    const wins = (p.windows || []).map((w) => {
      const reset = fmtReset(w.resetsAt);
      return ` ${w.name} ${w.usedPct != null ? w.usedPct + "% used" : "unknown"}${w.ageMs != null ? " · " + fmtAge(w.ageMs) : ""}${w.stale ? " · STALE" : ""}${reset ? " · resets " + reset : ""}${w.locked ? " · LOCKED" : ""}`;
    });
    console.log(`  ${p.label}${machine}${via}${age}:${wins.join("  ·") || " windows unknown"}${kept}${low}`);
  } else if (p.kind === "quota") {
    const reset = fmtReset(p.resetTime);
    const resetLine = p.resetTime == null ? "" : reset ? ` · resets ${reset}` : " · reset time passed";
    console.log(`  ${p.label}${p.plan ? " (" + p.plan + ")" : ""}${machine}${via}${age}: ${p.remainingPct != null ? p.remainingPct + "% left" : p.detail || "quota unknown"}${resetLine}${kept}${low}`);
  } else if (p.kind === "subscription") {
    console.log(`  ${p.label}${machine}${via}${age}: ${p.plan || "subscription"}${low}`);
  } else {
    const sym = p.currency === "CNY" ? "¥" : p.currency === "EUR" ? "€" : "$";
    const left = p.remaining != null ? `${sym}${p.remaining.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${p.currency} left` : "no limit / unknown";
    console.log(`  ${p.label}${machine}${via}${age}: ${left}${kept}${low}`);
  }
}
const lows = providers.filter((p) => p.low);
if (lows.length) console.log(`\n⚠ ${lows.length} provider(s) low: ${lows.map((p) => p.label).join(", ")}`);

const burn = (ledger.burn?.windows) || {};
console.log("\nBURN RATE");
for (const [name, w] of Object.entries(burn)) {
  console.log(`  ${name}: ${w.turns} turns · ${fmtCount(w.tokens)} tokens (${w.turnsPerHour} turns/h · ${fmtCount(w.tokensPerHour)} tokens/h)`);
  for (const s of w.bySeat || []) {
    console.log(`    ${s.persona}${s.project ? ":" + s.project : ""}: ${s.turns} turns · ${fmtCount(s.tokens)} tokens${s.failures ? ` · ${s.failures} failed` : ""}`);
  }
}

console.log("\nMACHINES");
const machines = (ledger.machines || []).filter(m => recentMachine(m));
if (!machines.length) console.log("  unknown — no machine beats and no seat machines on the hub");
for (const m of machines) {
  const beat = m.heartbeat ? `beat ${fmtAge(m.ageMs)}${m.stale ? " (STALE)" : ""}` : "no beat";
  console.log(`  ${m.machine}  · ${beat}`);
  console.log(`    load ${m.cpuPct != null ? m.cpuPct + "%" : "unknown"}${m.cores ? ` on ${m.cores} cores` : ""} · mem ${m.memUsed != null ? `${fmtBytes(m.memUsed)}/${fmtBytes(m.memTotal)} (${Math.round((m.memUsed / m.memTotal) * 100)}%)` : "unknown"} · pressure ${m.memPressurePct != null ? m.memPressurePct + "%" : "unknown"}`);
  console.log(`    swap ${m.swapUsed != null ? `${fmtBytes(m.swapUsed)}/${fmtBytes(m.swapTotal)}` : "unknown"} · disk free ${m.diskFree != null ? `${fmtBytes(m.diskFree)}/${fmtBytes(m.diskTotal)}` : "unknown"} · seats ${m.seatsOnline != null ? `${m.seatsOnline}/${m.seats} online` : "unknown"}`);
  console.log(`    ${guardianLine(m.guardian)}`);
}

console.log("\nSEATS");
const seats = ledger.seats || [];
if (!seats.length) console.log("  none visible");
for (const s of seats) {
  const live = s.online ? "online" : `last seen ${fmtAge(s.ageMs)}`;
  const last = s.lastTurn ? `last turn ${fmtAge(s.lastTurn.ageMs)} · ${s.lastTurn.outcome || "unknown"}` : "no turn in 7d";
  const model = s.model || "cli-default";
  const fault = s.fault ? ` · FAULT ${s.fault}: ${s.unconsumedWork?.count || 0} direct message(s) unconsumed for ${fmtAge(s.unconsumedWork?.ageMs)}` : "";
  console.log(`  ${s.session}  ${live} · ${model} · ${last}${s.machine ? ` · ${s.machine}` : ""}${fault}`);
  if (s.lastTurn?.stderrTail) console.log(`    redacted stderr tail:\n${s.lastTurn.stderrTail.split("\n").map(line => `      ${line}`).join("\n")}`);
}
