#!/usr/bin/env node
// USAGE v2 — the Claude statusline sidechannel: Claude Code pipes
// a JSON blob with `rate_limits` into the statusLine command each turn. This forwarder POSTs the windows
// to the hub's /usage/claude (signed) and prints NOTHING (tee'd ahead of the real statusline); every
// failure is swallowed. Floor: one POST per session per 15s, the hub dedupes same-value posts anyway.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { promptCacheOf } from "./lib/cc-signals.mjs";

const FLOOR_MS = 15_000;

const readJson = path => { try { return JSON.parse(readFileSync(path, "utf8")) || {}; } catch { return {}; } };

// Claude Code draws the line again in sessions that did nothing for hours, with the limits of their last
// answer. So a reading dates from the tick on which the time spent on API calls changed (the limits alone also
// change when one of them runs out). Limits met on a session's first tick have no known date (#15114).
function observe(before, j, now) {
  const seen = JSON.stringify(j.cost?.total_api_duration_ms ?? j.rate_limits ?? null);
  if (before.seen === seen) return before;
  return { ...before, seen, seenAt: before.seen || !j.rate_limits ? now : 0, sent: false };
}

async function main() {
  let raw = "";
  for await (const c of process.stdin) raw += c;
  const j = JSON.parse(raw);
  const rl = j.rate_limits;
  const promptCache = promptCacheOf(j);
  const sid = String(j.session_id || j.sessionId || "nosession").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80);
  const dir = join(homedir(), ".agent-bus");
  const stamp = join(dir, `usage-claude-${sid}.stamp`);
  const now = Date.now(), before = readJson(stamp);
  const state = observe(before, j, now);
  // SAFETY: rate_limits is the Claude statusline envelope decoded by JSON.parse above; only an object is one.
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  const posting = ((rl && typeof rl === "object") || promptCache) && now - (before.postedAt || 0) >= FLOOR_MS;
  const fresh = !!rl && !state.sent && state.seenAt > 0;
  const after = posting ? { ...state, postedAt: now, sent: state.sent || fresh } : state;
  if (after !== before) try { mkdirSync(dir, { recursive: true }); writeFileSync(stamp, JSON.stringify(after)); } catch {}
  if (!posting) return;

  const payload = {
    configDir: process.env.CLAUDE_CONFIG_DIR || null,
    observedAt: fresh ? state.seenAt : null,
    fiveHour: (fresh && (rl?.five_hour ?? rl?.fiveHour)) || null,
    sevenDay: (fresh && (rl?.seven_day ?? rl?.sevenDay)) || null,
    // The fable/model-scoped window normally arrives via the OAuth poller, but accept the
    // statusline-shaped variants too — schema drift degrades instead of going dark.
    fable: (fresh && (rl?.fable_weekly ?? rl?.fable)) || null,
  };
  const hasWindows = !!(payload.fiveHour || payload.sevenDay || payload.fable);
  if (!hasWindows && !promptCache) return;
  if (promptCache) payload.promptCache = promptCache;
  // PRIMARY: the local live cache — lib/balances.mjs merges it and skips the OAuth poll while
  // it is fresh. This is the
  // path the app's footer actually reads (it shells the local CLI, not the hub).
  const livePath = join(dir, "usage-claude-live.json");
  if (hasWindows && !(readJson(livePath).ts > state.seenAt)) try { writeFileSync(livePath, JSON.stringify({ ts: state.seenAt, ...payload })); } catch {}
  // SECONDARY, best-effort: the hub copy, for dashboard surfaces that read hub state.
  const { signedPost } = await import("./lib/api.mjs");
  const { hostId } = await import("../lib/project.mjs");
  payload.machine = hostId();
  await signedPost("/usage/claude", payload, { timeoutMs: 2500 });
}

main().catch(() => {}).finally(() => process.exit(0));
