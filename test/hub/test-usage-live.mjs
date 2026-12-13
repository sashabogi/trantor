#!/usr/bin/env node
// USAGE v2 contract test — the statusline sidechannel's hub half (/usage/claude):
// live windows PATCH the cached balances snapshot, same-value posts dedupe inside 30s,
// an empty payload refuses, and a full `trantor balances` push still wins the shape.
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`); }
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

console.log("# trantor live-usage tests (statusline sidechannel, hub half)");
const W = mkdtempSync(join(tmpdir(), "trantor-usage-"));
// GET /balances scopes server-side to the operator's PROFILE (never stray keys) — seed one, or
// the drill's providers are filtered out and every assertion reads an empty list.
mkdirSync(join(W, ".agent-bus"), { recursive: true });
writeFileSync(join(W, ".agent-bus", "profile.json"), JSON.stringify({ providers: { claude: "max", codex: "plus" } }));
const hub = await startTestHub({ dir: W });
const BASE = hub.base;
const post = (p, b) => fetch(BASE + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });

try {

  // A normal balances snapshot first — the sidechannel must PATCH it, not clobber it.
  const oldObservedAt = Date.now() - 45 * 60_000;
  await post("/balances", { ts: Date.now(), by: "t", balances: [
    { provider: "claude", label: "Claude", kind: "windows", ok: true, windows: [
      { name: "5h", usedPct: 40, resetsAt: 1, observedAt: oldObservedAt },
      { name: "Fable", usedPct: 57, resetsAt: 2, scoped: true, observedAt: oldObservedAt },
    ] },
    { provider: "codex", label: "Codex", kind: "windows", ok: true, windows: [{ name: "5h", usedPct: 7 }] },
  ] });

  // Live post in the statusline payload shape (used_percentage / resets_at, seconds epoch).
  let r = await post("/usage/claude", { fiveHour: { used_percentage: 44.6, resets_at: 1788200000 }, sevenDay: { utilization: 41 } });
  ok("a live post is accepted", r.status === 200, String(r.status));
  let bal = (await (await fetch(BASE + "/balances")).json());
  const claude = (bal.balances?.entries || bal.entries || []).find(e => e.provider === "claude");
  const fiveHour = claude?.windows?.find(w => w.name === "5h");
  const fable = claude?.windows?.find(w => w.name === "Fable");
  ok("the 5h window is PATCHED live (40 → 45)", fiveHour?.usedPct === 45, JSON.stringify(claude?.windows));
  ok("a patched window refreshes its observedAt and clears stale", fiveHour?.observedAt > oldObservedAt && fiveHour?.stale === false, JSON.stringify(fiveHour));
  ok("a window the post lacked survives untouched (Fable keeps 57)", fable?.usedPct === 57);
  ok("an unpatched cached Fable keeps its original observedAt and stale flag", fable?.observedAt === oldObservedAt && fable?.stale === true && fable?.ageMs >= 45 * 60_000, JSON.stringify(fable));
  ok("the entry is stamped live (liveTs + source)", claude?.liveTs > 0 && claude?.liveSource === "statusline");
  const codex = (bal.balances?.entries || bal.entries || []).find(e => e.provider === "codex");
  ok("other providers are untouched", codex?.windows?.[0]?.usedPct === 7);

  // Same values again inside 30s → deduped, no work.
  r = await post("/usage/claude", { fiveHour: { used_percentage: 44.6, resets_at: 1788200000 }, sevenDay: { utilization: 41 } });
  ok("a same-value post inside 30s dedupes", (await r.json()).deduped === true);

  // #12010: a live post that names a machine patches that machine's snapshot only.
  await post("/balances", { ts: Date.now(), by: "m1", machine: "MacBook", profile: { claude: "max" }, balances: [
    { provider: "claude", label: "Claude", kind: "windows", ok: true, windows: [{ name: "5h", usedPct: 10 }] } ] });
  await post("/balances", { ts: Date.now(), by: "m2", machine: "MacMini", profile: { claude: "max" }, balances: [
    { provider: "claude", label: "Claude", kind: "windows", ok: true, windows: [{ name: "5h", usedPct: 20 }] } ] });
  r = await post("/usage/claude", { machine: "MacMini", fiveHour: { used_percentage: 77, resets_at: 1788200000 } });
  ok("a machine-tagged live post is accepted", r.status === 200, String(r.status));
  const pct = async (m) => (await (await fetch(BASE + "/balances?machine=" + m)).json()).entries.find(e => e.provider === "claude")?.windows?.find(w => w.name === "5h")?.usedPct;
  ok("the named machine's 5h window is patched", (await pct("MacMini")) === 77);
  ok("the other machine's window is untouched", (await pct("MacBook")) === 10);

  // #12094: the statusline's prompt_cache stats land on the machine's Claude entry and come back from GET /balances.
  const cache = { warm: true, hitRatio: 0.94, requests: 14, misses: 2, ttl: "1h", recacheTokensIfCold: 45000, lastMissCause: "tools_changed" };
  r = await post("/usage/claude", { machine: "MacMini", fiveHour: { used_percentage: 78, resets_at: 1788200000 }, promptCache: cache });
  ok("a post carrying promptCache is accepted", r.status === 200, String(r.status));
  const claudeOf = async (m) => (await (await fetch(BASE + "/balances?machine=" + m)).json()).entries.find(e => e.provider === "claude");
  const mini = await claudeOf("MacMini");
  ok("GET /balances returns the machine's promptCache", mini?.promptCache?.hitRatio === 0.94 && mini.promptCache.warm === true && mini.promptCache.lastMissCause === "tools_changed", JSON.stringify(mini?.promptCache));
  ok("the other machine has no promptCache", (await claudeOf("MacBook"))?.promptCache === undefined);
  ok("the 5h window still patched alongside", mini?.windows?.find(w => w.name === "5h")?.usedPct === 78);
  r = await post("/usage/claude", { machine: "MacBook", promptCache: { ...cache, hitRatio: 0.5, bogus: "x" } });
  ok("a cache-only post is accepted", r.status === 200, String(r.status));
  const book = await claudeOf("MacBook");
  ok("a cache-only post stores the cache and drops unknown fields", book?.promptCache?.hitRatio === 0.5 && book.promptCache.bogus === undefined);
  ok("a cache-only post does not stamp the entry live", !book?.liveTs);
  r = await post("/usage/claude", { machine: "MacBook", promptCache: "junk" });
  ok("a non-object promptCache with no windows is a 400", r.status === 400);

  // Garbage refuses loudly.
  r = await post("/usage/claude", { hello: "nothing here" });
  ok("a payload with no usable windows is a 400", r.status === 400);
} catch (e) {
  ok("suite ran", false, String(e?.stack || e).slice(0, 300));
} finally {
  await hub.stop();
  rmSync(W, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
