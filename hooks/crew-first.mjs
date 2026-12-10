#!/usr/bin/env node
// #15450 PreToolUse (Task|Agent): an orchestrator launching a Claude helper while crew seats with
// quota sit free gets the crew-first rule and the free seats as context. Never a decision: the helper
// launches either way. The seats come from the hub capacity view on a short timeout, else from a
// cache under ten minutes old, else nothing is said. Sub-agent input and read-only helpers are ignored.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { failOpenAfter, readStdinWithin } from "./lib/fail-open.mjs";
import { resolveProject, busDirFor } from "../lib/project.mjs";
import { CREW_ORDER_RULE, wantsStandingRules } from "../lib/standing-rules.mjs";

failOpenAfter(Number(process.env.TRANTOR_CREW_FIRST_WATCHDOG_MS || 180));
const quiet = () => { process.stdout.write("{}"); process.exit(0); };

const HUB_TIMEOUT_MS = Number(process.env.TRANTOR_CREW_FIRST_HUB_MS || 110);
const FRESH_CACHE_MS = 60_000;
const STALE_CACHE_MS = 10 * 60_000;
const SEAT_ALIVE_MS = 15 * 60_000;
const READ_ONLY_HELPERS = new Set(["Explore", "Plan", "statusline-setup", "web-fetch", "claude-code-guide"]);

const cachePath = (project) => join(busDirFor(), "dispatcher", "capacity", `${encodeURIComponent(project)}.json`);
const readCache = (project) => { try { const row = JSON.parse(readFileSync(cachePath(project), "utf8")); return row?.v === 1 && row.envelope ? row : null; } catch { return null; } };
function writeCache(project, envelope) {
  try {
    const path = cachePath(project);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.${process.pid}.tmp`, JSON.stringify({ v: 1, cachedAtMs: Date.now(), envelope }) + "\n");
    renameSync(`${path}.${process.pid}.tmp`, path);
  } catch {}
}

async function capacityView(project) {
  const cached = readCache(project);
  const age = cached ? Date.now() - cached.cachedAtMs : Infinity;
  if (age < FRESH_CACHE_MS) return { envelope: cached.envelope, source: "cache", age };
  const { signedGet, relayUrl } = await import("./lib/api.mjs");
  const r = await signedGet(`${relayUrl(project)}/capacity?version=1&project=${encodeURIComponent(project)}`, { timeoutMs: HUB_TIMEOUT_MS, project });
  if (r.ok && r.json?.schemaVersion === 1) { writeCache(project, r.json); return { envelope: r.json, source: "hub", age: 0 }; }
  if (age < STALE_CACHE_MS) return { envelope: cached.envelope, source: "cache", age };
  return null;
}

/** Seats of this project that are idle, alive, and on an account not known to be out of quota. */
function freeSeats(envelope, project) {
  const snap = envelope?.snapshot;
  if (!snap || !Array.isArray(snap.seats)) return [];
  const asOf = Number(snap.asOfMs) || Date.now();
  const accounts = new Map((snap.accounts || []).map(a => [a.id, a]));
  const exhausted = (accountId) => {
    const windows = accounts.get(accountId)?.windows || [];
    return windows.some(w => w.remaining?.value != null && w.remaining.value <= (w.reserve || 0));
  };
  return snap.seats.filter(s => (!s.project || s.project === project) && !s.busy
    && s.lastBeatMs != null && asOf - s.lastBeatMs <= SEAT_ALIVE_MS && !exhausted(s.accountId));
}

try {
  const input = JSON.parse((await readStdinWithin(60)) || "{}");
  if (input.agent_id) quiet();
  if (input.tool_name !== "Agent" && input.tool_name !== "Task") quiet();
  if (READ_ONLY_HELPERS.has(String(input.tool_input?.subagent_type || ""))) quiet();
  const project = resolveProject(input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  if (!wantsStandingRules(project)) quiet();
  const view = await capacityView(project);
  const seats = view ? freeSeats(view.envelope, project) : [];
  if (!seats.length) quiet();
  const names = seats.slice(0, 8).map(s => `${s.agent || s.id}${s.model ? ` (${s.model})` : ""}`).join(", ");
  const from = view.source === "hub" ? "hub capacity view, just now" : `cached capacity view, ${Math.round(view.age / 1000)}s old`;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext:
    `trantor reminder (standing rule 2, crew first): ${seats.length} crew seat(s) are free with quota: ${names}${seats.length > 8 ? ", …" : ""} (${from}). ` +
    `${CREW_ORDER_RULE} If this helper does build work a seat could take, contract the seat over the bus instead; if it stays a helper, say why on the card.` } }));
  process.exit(0);
} catch {
  quiet();
}
